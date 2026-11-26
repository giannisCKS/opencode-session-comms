import type { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import { sessionCommsRpc } from "../rpc.js";
import { createController } from "./controller.js";
import { resolveActiveSession } from "./session.js";

function askTimeoutOption(options: Readonly<Record<string, unknown>>): number | undefined {
  const value = options.askTimeoutMs;
  return typeof value === "number" ? value : undefined;
}

export default {
  id: "opencode-session-comms.tui",
  setup(context: Context) {
    const askTimeoutMs = askTimeoutOption(context.options);
    const controller = createController({
      rpc: context.client.rpc(sessionCommsRpc),
      dialog: context.ui.dialog,
      toast: context.ui.toast,
      activeSession: () =>
        resolveActiveSession({
          route: () => context.ui.router.current(),
          panel: () => context.ui.panel.current(),
          tabs: () => (context.ui.tabs.enabled() ? context.ui.tabs.list() : []),
        }),
      formatPath: (value) => context.ui.format.path(value),
      ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "session-comms.open",
          title: "Session Comms",
          description: "Message another local session.",
          group: "Session Comms",
          bind: "alt+m",
          palette: true,
          slash: { name: "session-comms" },
          run: () => controller.open(),
        },
        {
          // Returns false when idle so unrelated Escape bindings keep working.
          id: "session-comms.stop-wait",
          title: "Stop waiting for a Session Comms reply",
          group: "Session Comms",
          bind: "escape",
          run: () => {
            if (!controller.stopWaiting()) return false;
          },
        },
      ],
      bindings: ["session-comms.open", "session-comms.stop-wait"],
    }));

    return () => controller.dispose();
  },
} satisfies Plugin.Definition;
