--!strict
-- Focused fake-host test for session-comms/presence.luau. Run from this folder: luau session-comms.test.luau

local P = require("./session-comms/presence")

local function sid(c: string): string
    return "ses_" .. string.rep(c, 26)
end

local localA = sid("a")
local localB = sid("b")
local localC = sid("c")
local remote = sid("r")

type Call = { path: string, body: any }

local function host(initial: { any })
    local tabs = initial
    local calls: { Call } = {}
    local clock = 0
    local healthy = true
    local scope = "local"
    local isLocal = true
    local state = P.new({
        instanceID = "test-instance",
        sessions = function()
            return tabs
        end,
        serverKey = function(): string?
            return scope
        end,
        serverIsLocal = function(): boolean
            return isLocal
        end,
        now = function(): number
            return clock
        end,
        request = function(path: string, body: any): any
            calls[#calls + 1] = { path = path, body = body }
            if not healthy then
                error("offline")
            end
            return { ok = true }
        end,
    })
    local function at(now: number)
        clock = now
    end
    local function setHealthy(value: boolean)
        healthy = value
    end
    local function setScope(value: string)
        scope = value
    end
    local function setLocal(value: boolean)
        isLocal = value
    end
    local function setTabs(nextTabs: { any })
        tabs = nextTabs
    end
    return state, calls, at, setHealthy, setScope, setTabs, setLocal
end

local function action(call: Call): string
    return string.sub(call.path, #"/api/rpc/opencode.session-comms/" + 1)
end

local function expect(condition: boolean, message: string)
    if not condition then
        error(message, 2)
    end
end

-- An initial empty window sends nothing.
do
    local state, calls = host({})
    P.tick(state)
    expect(#calls == 0, "initial empty snapshot sends nothing")
end

-- Remote-server tabs are excluded, the rest sorted, duplicates collapsed.
do
    local state, calls = host({
        { id = remote, serverId = "remote" },
        { id = localB, serverId = "local" },
        { id = localA, serverId = "local" },
        { id = localA, serverId = "local" },
    })
    P.tick(state)
    expect(#calls == 1, "first tick registers")
    expect(action(calls[1]) == "register", "first action is register")
    local ids = calls[1].body.input.sessionIDs
    expect(#ids == 2 and ids[1] == localA and ids[2] == localB, "deduped sorted local snapshot")
    expect(calls[1].body.input.revision == 1, "first revision")
end

-- No write between heartbeats; a heartbeat is due at 15 s.
do
    local state, calls, at = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    at(4_999)
    P.tick(state)
    expect(#calls == 1, "no write between heartbeats")
    at(15_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "heartbeat", "heartbeat at 15 s")
    expect(calls[2].body.input.revision == 2, "heartbeat revision")
    at(20_000)
    P.tick(state)
    expect(#calls == 2, "heartbeat resets the timer")
    at(30_000)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "heartbeat", "next heartbeat at 30 s")
end

-- A changed snapshot registers, including after a failed attempt.
do
    local state, calls, at, setHealthy, _setScope, setTabs = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    at(1_000)
    setTabs({ { id = localA, serverId = "local" }, { id = localC, serverId = "local" } })
    setHealthy(false)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "register", "failed change still attempts register")
    expect(calls[2].body.input.revision == 2, "failed attempt advances revision")
    expect(state.mayHaveLease, "failure keeps may-have-lease")
    at(2_000)
    setHealthy(true)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "register", "retry next tick")
    local ids = calls[3].body.input.sessionIDs
    expect(#ids == 2 and ids[1] == localA and ids[2] == localC, "retry carries the new snapshot")
    expect(calls[3].body.input.revision == 3, "retry revision stays monotonic")
end

-- An empty snapshot unregisters once, without an ambiguous empty sessionIDs table.
do
    local state, calls, at, _setHealthy, _setScope, setTabs = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    at(1_000)
    setTabs({})
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "unregister", "empty snapshot unregisters")
    expect(calls[2].body.input.sessionIDs == nil, "unregister omits sessionIDs")
    at(6_000)
    P.tick(state)
    expect(#calls == 2, "empty snapshot does not repeat unregister")
    setTabs({ { id = localB, serverId = "local" } })
    at(7_000)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "register", "reopened tab registers again")
end

-- Remote scope sends nothing, even with local tabs, and re-registers on return.
do
    local state, calls, at, _setHealthy, setScope = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    expect(#calls == 1, "initial local registration")
    setScope("remote:dev")
    at(20_000)
    P.tick(state)
    expect(#calls == 1, "remote scope makes no request")
    expect(state.mayHaveLease, "remote scope preserves may-have-lease")
    setScope("local")
    at(25_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "register", "returning to local registers")
end

-- Remote scope and a nonlocal live primary each block requests independently.
do
    local state, calls, at, _setHealthy, setScope, _setTabs, setLocal = host({ { id = localA, serverId = "local" } })
    setLocal(false)
    P.tick(state)
    expect(#calls == 0, "nonlocal primary sends nothing in local scope")
    expect(not state.mayHaveLease, "nonlocal primary marks no lease")
    setLocal(true)
    at(5_000)
    P.tick(state)
    expect(#calls == 1 and action(calls[1]) == "register", "local primary registers")
    setScope("remote:dev")
    at(10_000)
    P.tick(state)
    expect(#calls == 1, "remote scope sends nothing with a local primary")
end

-- A registration whose response is lost must still be undone when the window empties.
do
    local state, calls, at, setHealthy, _setScope, setTabs = host({ { id = localA, serverId = "local" } })
    setHealthy(false)
    P.tick(state)
    expect(#calls == 1 and state.mayHaveLease, "first attempt marks may-have-lease before the response")
    expect(state.sentKey == nil, "failed response is not acknowledged")
    setTabs({})
    setHealthy(true)
    at(5_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "unregister", "empty clears a lost-response registration")
    expect(not state.mayHaveLease, "successful unregister clears may-have-lease")
end

-- A committed-but-unacknowledged unregister still forgets the old snapshot.
do
    local state, calls, at, setHealthy, _setScope, setTabs = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    expect(#calls == 1 and action(calls[1]) == "register", "initial registration")
    setHealthy(false)
    setTabs({})
    at(5_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "unregister", "empty attempts unregister")
    expect(calls[2].body.input.revision == 2, "unregister revision")
    expect(state.mayHaveLease, "lost unregister keeps may-have-lease")
    expect(state.sentKey == nil, "empty forgets the old snapshot before the ack")
    setHealthy(true)
    setTabs({ { id = localA, serverId = "local" } })
    at(6_000)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "register", "reopening before heartbeat registers immediately")
    expect(calls[3].body.input.revision == 3, "register revision exceeds the unregister")
    local ids = calls[3].body.input.sessionIDs
    expect(#ids == 1 and ids[1] == localA, "reopened snapshot carried")
end

-- A confirmed lease survives a remote pause and is cleared when empty back on local.
do
    local state, calls, at, _setHealthy, setScope, setTabs = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    setScope("remote:dev")
    at(5_000)
    P.tick(state)
    expect(#calls == 1 and state.mayHaveLease, "pause preserves may-have-lease")
    expect(state.sentKey == nil, "pause invalidates the acknowledged snapshot")
    setTabs({})
    at(10_000)
    P.tick(state)
    expect(#calls == 1, "empty while paused sends nothing")
    setScope("local")
    at(15_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "unregister", "empty after leaving the pause unregisters")
    expect(not state.mayHaveLease, "unregister after pause clears may-have-lease")
end

-- A failure forgets its acknowledgement, so a revert to the old snapshot re-registers.
do
    local state, calls, at, setHealthy, _setScope, setTabs = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    setTabs({ { id = localA, serverId = "local" }, { id = localC, serverId = "local" } })
    setHealthy(false)
    at(5_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "register", "changed snapshot attempts register")
    expect(state.sentKey == nil, "failed request invalidates the acknowledged snapshot")
    setTabs({ { id = localA, serverId = "local" } })
    setHealthy(true)
    at(10_000)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "register", "revert registers instead of skipping")
    local ids = calls[3].body.input.sessionIDs
    expect(#ids == 1 and ids[1] == localA, "revert carries the previous set")
    expect(calls[3].body.input.revision == 3, "revert revision is monotonic")
end

-- A backwards clock must not silence an unchanged heartbeat.
do
    local state, calls, at = host({ { id = localA, serverId = "local" } })
    P.tick(state)
    at(20_000)
    P.tick(state)
    expect(#calls == 2 and action(calls[2]) == "heartbeat", "heartbeat before the clock moves back")
    at(5_000)
    P.tick(state)
    expect(#calls == 3 and action(calls[3]) == "heartbeat", "backwards clock still heartbeats")
end

-- A thrown request is contained and retried, never concurrently.
do
    local state, calls, at = host({ { id = localA, serverId = "local" } })
    local healthy = false
    state.request = function(path: string, body: any): any
        calls[#calls + 1] = { path = path, body = body }
        if not healthy then
            error("host request failed")
        end
        return { ok = false }
    end
    P.tick(state)
    expect(#calls == 1 and state.mayHaveLease, "thrown request marks may-have-lease")
    at(5_000)
    P.tick(state)
    expect(#calls == 2, "thrown request retried next tick")
    healthy = true
    state.request = function(path: string, body: any): any
        calls[#calls + 1] = { path = path, body = body }
        return { ok = true }
    end
    at(10_000)
    P.tick(state)
    expect(#calls == 3 and state.mayHaveLease, "successful retry records presence")
end

-- The snapshot is capped at 64 stable, sorted IDs.
do
    local tabs = {}
    for i = 1, 70 do
        tabs[i] = { id = "ses_" .. string.format("%026d", i), serverId = "local" }
    end
    local state, calls = host(tabs)
    P.tick(state)
    local ids = calls[1].body.input.sessionIDs
    expect(#ids == P.MAX_PRESENCE_SESSIONS, "snapshot capped at 64")
    for i = 2, #ids do
        expect(ids[i - 1] < ids[i], "snapshot sorted")
    end
    expect(ids[1] == "ses_" .. string.format("%026d", 1), "cap keeps the first sorted IDs")
end

print("session-comms.test.luau: ok")
