--!strict
-- Presence state for one window: a bounded, sorted snapshot of its open local sessions, sent
-- only when it changes or the lease needs a heartbeat. Pure so a fake host can drive it.

local M = {}

M.POLL_SECONDS = 5
M.HEARTBEAT_MS = 15_000
M.MAX_PRESENCE_SESSIONS = 64

local ROUTE = "/api/rpc/opencode.session-comms/"

export type Deps = {
    instanceID: string,
    sessions: () -> { any },
    serverKey: () -> string?,
    serverIsLocal: () -> boolean,
    now: () -> number,
    request: (path: string, body: any) -> any,
}

export type State = {
    instanceID: string,
    sessions: () -> { any },
    serverKey: () -> string?,
    serverIsLocal: () -> boolean,
    now: () -> number,
    request: (path: string, body: any) -> any,
    revision: number,
    -- The last snapshot the server acknowledged. Nil after a failure or pause.
    sentKey: string?,
    -- A request may have reached the server even when its response was lost. Stays true until
    -- an unregister succeeds, so an empty window never strands a lease.
    mayHaveLease: boolean,
    heartbeatAt: number,
}

local function validSessionID(id: string): boolean
    return #id == 30 and string.match(id, "^ses_[0-9A-Za-z]+$") ~= nil
end

function M.new(deps: Deps): State
    return {
        instanceID = deps.instanceID,
        sessions = deps.sessions,
        serverKey = deps.serverKey,
        serverIsLocal = deps.serverIsLocal,
        now = deps.now,
        request = deps.request,
        revision = 0,
        sentKey = nil,
        mayHaveLease = false,
        heartbeatAt = 0,
    }
end

function M.snapshot(sessions: { any }): { string }
    local ids: { string } = {}
    local seen: { [string]: boolean } = {}
    for _, entry in sessions do
        local id = entry.id
        if entry.serverId == "local" and type(id) == "string" then
            local sessionID = id :: string
            if not seen[sessionID] and validSessionID(sessionID) then
                seen[sessionID] = true
                ids[#ids + 1] = sessionID
            end
        end
    end
    table.sort(ids)
    local limit = M.MAX_PRESENCE_SESSIONS
    if #ids > limit then
        for i = #ids, limit + 1, -1 do
            ids[i] = nil
        end
    end
    return ids
end

local function send(state: State, action: string, ids: { string }?): boolean
    state.revision += 1
    local input: any = {
        instanceID = state.instanceID,
        revision = state.revision,
    }
    -- An empty sessionIDs table serializes ambiguously, so unregister omits it.
    if ids ~= nil then
        input.sessionIDs = ids
    end
    local ok, response = pcall(state.request, ROUTE .. action, { input = input })
    return ok and type(response) == "table" and response.ok == true
end

function M.tick(state: State)
    -- The window's key can say local while --server or OPENCODE_SERVER_URL points its primary
    -- elsewhere. Both the key and the live server's own locality must hold, so session IDs never
    -- reach a remote server. Pausing keeps mayHaveLease so a later empty local window unregisters.
    if state.serverKey() ~= "local" or not state.serverIsLocal() then
        state.sentKey = nil
        return
    end

    local ids = M.snapshot(state.sessions())
    local now = state.now()

    if #ids == 0 then
        -- Forget the old snapshot as soon as empty is observed. An unregister can commit and lose
        -- its response, so `sentKey` must not claim that set is still acknowledged.
        state.sentKey = nil
        if state.mayHaveLease and send(state, "unregister", nil) then
            state.mayHaveLease = false
            state.heartbeatAt = 0
        end
        return
    end

    local key = table.concat(ids, "\n")
    local changed = state.sentKey ~= key
    -- A backwards clock also counts as due; a negative elapsed time must not silence heartbeats.
    local heartbeatSettled = now >= state.heartbeatAt and now < state.heartbeatAt + M.HEARTBEAT_MS
    if not changed and heartbeatSettled then
        return
    end

    -- Set before the await: a lost response must still be undone by a later unregister.
    state.mayHaveLease = true
    local action: string = if changed then "register" else "heartbeat"
    if send(state, action, ids) then
        state.sentKey = key
        state.heartbeatAt = now
    else
        state.sentKey = nil
    end
end

return M
