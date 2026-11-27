import { MAX_PRESENCE_SESSIONS, PRESENCE_LEASE_MS } from "../rpc.js";

/** Poll interval for tab-set changes. Heartbeat cadence stays within the lease bound. */
export const PRESENCE_PUBLISH_MS = 5_000;
/** Matches the native component's logical request timeout. */
export const PRESENCE_REQUEST_TIMEOUT_MS = 5_000;

type PresenceRequestOptions = { readonly signal?: AbortSignal };

export type PresenceRpc = {
  register(input: {
    readonly instanceID: string;
    readonly revision?: number;
    readonly sessionID?: string;
    readonly sessionIDs?: readonly string[];
  }, options?: PresenceRequestOptions): Promise<unknown>;
  heartbeat(input: {
    readonly instanceID: string;
    readonly revision?: number;
    readonly sessionID?: string;
    readonly sessionIDs?: readonly string[];
  }, options?: PresenceRequestOptions): Promise<unknown>;
  unregister(input: {
    readonly instanceID: string;
    readonly revision?: number;
  }, options?: PresenceRequestOptions): Promise<unknown>;
};

export type PresenceSource = {
  readonly tabsEnabled: () => boolean;
  readonly tabs: () => readonly { readonly sessionID: string }[];
  readonly activeSession: () => string | undefined;
};

export type PresenceSnapshot = {
  /** Legacy route, sent only when tabs are disabled. */
  readonly sessionID?: string;
  /** Authoritative tab set when present; empty means no open tabs. */
  readonly sessionIDs?: string[];
};

function cleanSessionID(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * With tabs enabled, the open-tab snapshot is authoritative and the displayed
 * route is not published. Without tabs, the current route is the fallback.
 */
export function presenceSnapshot(
  source: PresenceSource,
  limit = MAX_PRESENCE_SESSIONS,
): PresenceSnapshot {
  if (source.tabsEnabled()) {
    const sessionIDs: string[] = [];
    for (const tab of source.tabs()) {
      const id = cleanSessionID(tab.sessionID);
      if (!id || sessionIDs.includes(id)) continue;
      sessionIDs.push(id);
      if (sessionIDs.length >= limit) break;
    }
    return { sessionIDs };
  }
  const sessionID = cleanSessionID(source.activeSession());
  return sessionID === undefined ? {} : { sessionID };
}

function makeInstanceID(): string {
  const random =
    globalThis.crypto?.randomUUID?.().replaceAll("-", "") ??
    Math.random().toString(36).slice(2);
  return `tui-${random.slice(0, 32)}`;
}

export type PresencePublisher = {
  start(): void;
  publish(): Promise<void>;
  dispose(): Promise<void>;
};

/**
 * One lease per TUI client. Every payload replaces the whole tab set.
 * Presence is advisory: failures are ignored and retried on the next tick.
 */
export function createPresencePublisher(options: {
  readonly rpc: PresenceRpc;
  readonly source: PresenceSource;
  readonly instanceID?: string;
  readonly intervalMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
}): PresencePublisher {
  const instanceID = options.instanceID ?? makeInstanceID();
  const intervalMs = options.intervalMs ?? PRESENCE_PUBLISH_MS;
  const heartbeatMs = options.heartbeatMs ?? PRESENCE_LEASE_MS / 3;
  const now = options.now ?? Date.now;

  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let busy = false;
  let lastKey: string | undefined;
  let lastSentAt = 0;
  let revision = 0;
  let queue: Promise<void> = Promise.resolve();
  let disposal: Promise<void> | undefined;

  async function send(): Promise<void> {
    if (disposed) return;
    try {
      const snapshot = presenceSnapshot(options.source);
      const key = JSON.stringify([snapshot.sessionID ?? null, snapshot.sessionIDs ?? null]);
      const changed = key !== lastKey;
      const due = now() - lastSentAt >= heartbeatMs;
      if (!changed && !due) return;

      const input = {
        instanceID,
        revision: (revision += 1),
        ...(snapshot.sessionIDs === undefined ? {} : { sessionIDs: snapshot.sessionIDs }),
        ...(snapshot.sessionID === undefined ? {} : { sessionID: snapshot.sessionID }),
      };
      // Abort bounds this client's wait only; the server may still finish a
      // started write, so mutations carry a monotonic revision.
      const request = { signal: AbortSignal.timeout(PRESENCE_REQUEST_TIMEOUT_MS) };
      await (lastKey === undefined || changed
        ? options.rpc.register(input, request)
        : options.rpc.heartbeat(input, request));
      lastKey = key;
      lastSentAt = now();
    } catch {
      // A failed snapshot or write leaves the previous key unset so the next tick retries.
    }
  }

  return {
    start() {
      if (disposed || timer !== undefined) return;
      void this.publish();
      timer = setInterval(() => {
        void this.publish();
      }, intervalMs);
      (timer as { unref?: () => void }).unref?.();
    },

    publish() {
      if (disposed) return Promise.resolve();
      if (busy) return queue;
      busy = true;
      queue = (async () => {
        try {
          await send();
        } finally {
          busy = false;
        }
      })();
      return queue;
    },

    dispose() {
      if (disposal) return disposal;
      disposed = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      disposal = queue
        .catch(() => undefined)
        .then(async () => {
          try {
            await options.rpc.unregister(
              { instanceID, revision: (revision += 1) },
              { signal: AbortSignal.timeout(PRESENCE_REQUEST_TIMEOUT_MS) },
            );
          } catch {
            // The lease expires within PRESENCE_LEASE_MS.
          }
        });
      return disposal;
    },
  };
}
