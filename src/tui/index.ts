import type { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import { sessionCommsRpc } from "../rpc.js";
import { createController } from "./controller.js";
import { createPresencePublisher } from "./presence.js";
import { resolveActiveSession } from "./session.js";

function askTimeoutOption(options: Readonly<Record<string, unknown>>): number | undefined {
  const value = options.askTimeoutMs;
  return typeof value === "number" ? value : undefined;
}

export default {
  id: "opencode-session-comms.tui",
  setup(context: Context) {
    const askTimeoutMs = askTimeoutOption(context.options);
    const rpc = context.client.rpc(sessionCommsRpc);
    const activeSession = () =>
      resolveActiveSession({
        route: () => context.ui.router.current(),
        panel: () => context.ui.panel.current(),
        tabs: () => (context.ui.tabs.enabled() ? context.ui.tabs.list() : []),
      });
    const controller = createController({
      rpc,
      dialog: context.ui.dialog,
      toast: context.ui.toast,
      activeSession,
      formatPath: (value) => context.ui.format.path(value),
      ...(askTimeoutMs === undefined ? {} : { askTimeoutMs }),
    });
    const presence = createPresencePublisher({
      rpc,
      source: {
        tabsEnabled: () => context.ui.tabs.enabled(),
        tabs: () => context.ui.tabs.list(),
        activeSession,
      },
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
          // Only handles keys while a reply prompt owns the action.
          id: "session-comms.reply-image",
          title: "Attach clipboard image to reply",
          description: "Reads one image from the clipboard for the open Session Comms reply.",
          group: "Session Comms",
          bind: "alt+v",
          run: () => {
            if (!controller.replyImageActive()) return false;
            void controller.attachReplyImage();
          },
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
      bindings: [
        "session-comms.open",
        "session-comms.reply-image",
        "session-comms.stop-wait",
      ],
    }));

    // Start only after the keymap layer registers, so a setup failure leaves no lease.
    presence.start();

    return async () => {
      controller.dispose();
      await presence.dispose();
    };
  },
} satisfies Plugin.Definition;
