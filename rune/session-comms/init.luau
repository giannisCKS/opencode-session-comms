--!strict
-- Window half: one presence lease per window. Each window sees only its own tabs, so this is the
-- finest scope the host offers; the server unions lease snapshots.

local plugin = require("@opencode/plugin")
local presence = require("@self/presence")

return plugin.defineWindow(function(ctx)
    local Sessions = ctx:GetService("Sessions")
    local Server = ctx:GetService("Server")
    local Servers = ctx:GetService("Servers")
    local System = ctx:GetService("System")

    local function endpointIsLocal(): boolean
        return Servers:Current() == "local" and Server:IsLocal()
    end

    local state = presence.new({
        instanceID = System:RandomId(),
        sessions = function()
            return Sessions:Open()
        end,
        serverKey = function(): string?
            return Servers:Current()
        end,
        serverIsLocal = function(): boolean
            return Server:IsLocal()
        end,
        now = function(): number
            return System:Now()
        end,
        request = function(path: string, body: any): any
            -- Recheck adjacent to dispatch: an unprefixed request uses this window's server, so
            -- both checks must pass for the same endpoint. Fail closed if either changed.
            if not endpointIsLocal() then
                return nil
            end
            return Server:RequestAsync("POST", path, body)
        end,
    })

    task.spawn(function()
        while true do
            presence.tick(state)
            task.wait(presence.POLL_SECONDS)
        end
    end)
end)
