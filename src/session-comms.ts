import { Plugin } from "@opencode/plugin";
import { createPlugin as createCorePlugin } from "./server/plugin.js";
import { SessionCommsService as CoreSessionCommsService } from "./server/service.js";
import { createCoordinationState } from "./server/state.js";
import { runToolAction as runToolActionCore } from "./server/tool.js";
import type { Context, Origin } from "./server/model.js";

const coordination = createCoordinationState();

export { SessionCommsError } from "./server/util.js";
export {
  loadAliases,
  listSessions,
  resolveSession,
  rosterEntry,
} from "./server/sessions.js";
export {
  formatEnvelope,
  formatPeerMessage,
  formatPending,
  formatQueued,
  formatReceipt,
  formatSessionList,
  formatSessionStatus,
} from "./server/format.js";
export type { PeerEnvelope } from "./server/model.js";

/** Each entrypoint module copy owns the coordination state its services share. */
export class SessionCommsService extends CoreSessionCommsService {
  constructor(ctx: Context) {
    super(ctx, coordination);
  }
}

export function resetSessionCommsRegistryForTests(): void {
  coordination.reset();
}

export function setPresenceClockForTests(now?: () => number): void {
  coordination.setPresenceClock(now);
}

export async function runToolAction(
  ctx: Context,
  raw: unknown,
  sessionID: string,
  origin: Origin = {},
  service: SessionCommsService = new SessionCommsService(ctx),
  signal?: AbortSignal,
): Promise<string> {
  return runToolActionCore(ctx, raw, sessionID, origin, service, signal);
}

export function createPlugin(): Plugin.Plugin {
  return createCorePlugin({ serviceFactory: (ctx) => new SessionCommsService(ctx) });
}

export default Plugin.define(createPlugin());
