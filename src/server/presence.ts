import { MAX_PRESENCE_INSTANCES, MAX_PRESENCE_SESSIONS, PRESENCE_LEASE_MS } from "../rpc.js";
import {
  FULL_SESSION_ID,
  INSTANCE_ID,
  PRESENCE_KEY_PREFIX,
  PRESENCE_VERSION,
} from "./constants.js";
import type { Context, PresenceLease } from "./model.js";

/** Bounded scan leaves headroom for expired keys until a registration prunes them. */
const PRESENCE_SCAN_LIMIT = MAX_PRESENCE_INSTANCES * 2;
/** Long enough to outlive any plausible delayed server handler for the same client. */
const PRESENCE_TOMBSTONE_MS = PRESENCE_LEASE_MS;
const PRESENCE_LOCKS_KEY = Symbol.for("opencode.session-comms.presence-locks.v1");

type StoredPresence = {
  readonly revision: number | undefined;
  readonly tombstone: boolean;
  readonly sessionID: string | null;
  readonly sessionIDs: string[] | undefined;
  readonly expiresAt: number;
};

export type PresenceWriteResult = {
  readonly applied: boolean;
  readonly sessionID: string | null;
};

function trimPresence(leases: Map<string, PresenceLease>): void {
  if (leases.size <= MAX_PRESENCE_INSTANCES) return;
  const excess = [...leases.entries()]
    .sort((left, right) => left[1].expiresAt - right[1].expiresAt)
    .slice(0, leases.size - MAX_PRESENCE_INSTANCES);
  for (const [instanceID] of excess) leases.delete(instanceID);
}

/** Snapshot entries are advisory, so filter bad ones instead of rejecting the lease. */
function readSessionIDs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sessionIDs: string[] = [];
  for (const entry of value.slice(0, MAX_PRESENCE_SESSIONS * 2)) {
    if (typeof entry !== "string" || !FULL_SESSION_ID.test(entry)) continue;
    if (!sessionIDs.includes(entry)) sessionIDs.push(entry);
    if (sessionIDs.length >= MAX_PRESENCE_SESSIONS) break;
  }
  return sessionIDs;
}

/** One storage key per instance keeps concurrent writers from rewriting each other's leases. */
export function presenceStorageKey(instanceID: string): string {
  return `${PRESENCE_KEY_PREFIX}${encodeURIComponent(instanceID)}`;
}

/**
 * Module copies share this map through `globalThis`, so mutations for one
 * instance serialize across RPC and tool entrypoints in the same process.
 * Cross-process ordering relies on the optional client revision.
 */
function presenceLocks(): Map<string, Promise<void>> {
  const scope = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = scope[PRESENCE_LOCKS_KEY];
  if (existing instanceof Map) return existing as Map<string, Promise<void>>;
  const created = new Map<string, Promise<void>>();
  scope[PRESENCE_LOCKS_KEY] = created;
  return created;
}

async function withPresenceLock<T>(instanceID: string, operation: () => Promise<T>): Promise<T> {
  const locks = presenceLocks();
  const previous = locks.get(instanceID) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate, () => gate);
  locks.set(instanceID, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(instanceID) === tail) locks.delete(instanceID);
  }
}

function parseStoredPresence(instanceID: string, value: unknown): StoredPresence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  // The key scopes ownership, and the value must agree with it.
  if (state.version !== PRESENCE_VERSION || state.instanceID !== instanceID) return undefined;
  const rawRevision = state.revision;
  if (
    rawRevision !== undefined &&
    (typeof rawRevision !== "number" || !Number.isSafeInteger(rawRevision) || rawRevision < 0)
  ) {
    return undefined;
  }
  const tombstone = state.tombstone;
  if (tombstone !== undefined && typeof tombstone !== "boolean") return undefined;
  const sessionID = state.sessionID;
  if (sessionID !== null && (typeof sessionID !== "string" || !FULL_SESSION_ID.test(sessionID))) {
    return undefined;
  }
  const expiresAt = state.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  return {
    revision: rawRevision,
    tombstone: tombstone === true,
    sessionID,
    sessionIDs: readSessionIDs(state.sessionIDs),
    expiresAt,
  };
}

async function readStoredPresence(
  ctx: Context,
  instanceID: string,
): Promise<StoredPresence | undefined> {
  return parseStoredPresence(instanceID, await ctx.storage.get(presenceStorageKey(instanceID)));
}

/** A write with an optional revision may not overwrite a newer stored revision. */
function writeAllowed(
  revision: number | undefined,
  current: StoredPresence | undefined,
  now: number,
): boolean {
  if (!current || current.expiresAt <= now) return true;
  if (revision === undefined) return current.revision === undefined;
  if (current.revision === undefined) return true;
  return revision > current.revision;
}

/** Unregister may clear its own newer lease, but an older delayed unregister may cancel nothing. */
function unregisterAllowed(
  revision: number | undefined,
  current: StoredPresence | undefined,
  now: number,
): boolean {
  if (!current || current.expiresAt <= now) return true;
  if (revision === undefined || current.revision === undefined) return true;
  return revision >= current.revision;
}

/**
 * Expired instances are reported for best-effort pruning. Each instance owns
 * its key, so a stale writer cannot restore another instance's closed tab.
 */
export async function readPresence(
  ctx: Context,
  now: number,
  expired?: string[],
): Promise<Map<string, PresenceLease>> {
  const result = await ctx.storage.scan({
    prefix: PRESENCE_KEY_PREFIX,
    limit: PRESENCE_SCAN_LIMIT,
  });
  const leases = new Map<string, PresenceLease>();
  // Small tolerance covers clock origin differences between independently loaded modules.
  const limit = now + PRESENCE_LEASE_MS + 5_000;
  for (const entry of result.entries) {
    let instanceID: string;
    try {
      instanceID = decodeURIComponent(entry.key.slice(PRESENCE_KEY_PREFIX.length));
    } catch {
      continue;
    }
    if (!INSTANCE_ID.test(instanceID)) continue;
    if (leases.has(instanceID)) continue;
    const stored = parseStoredPresence(instanceID, entry.value);
    if (!stored) continue;
    if (stored.expiresAt <= now) {
      expired?.push(instanceID);
      continue;
    }
    if (stored.tombstone) continue;
    // Reject implausibly future deadlines so corrupt data cannot create an immortal lease.
    if (stored.expiresAt > limit) continue;
    leases.set(instanceID, {
      sessionID: stored.sessionID,
      ...(stored.sessionIDs === undefined ? {} : { sessionIDs: stored.sessionIDs }),
      expiresAt: stored.expiresAt,
    });
  }
  trimPresence(leases);
  return leases;
}

export async function writePresence(
  ctx: Context,
  instanceID: string,
  lease: PresenceLease,
  revision: number | undefined,
  now: number,
): Promise<PresenceWriteResult> {
  return withPresenceLock(instanceID, async () => {
    const current = await readStoredPresence(ctx, instanceID);
    if (!writeAllowed(revision, current, now)) {
      return { applied: false, sessionID: current?.sessionID ?? null };
    }
    await ctx.storage.set(
      presenceStorageKey(instanceID),
      {
        version: PRESENCE_VERSION,
        instanceID,
        ...(revision === undefined ? {} : { revision }),
        sessionID: lease.sessionID,
        ...(lease.sessionIDs === undefined ? {} : { sessionIDs: lease.sessionIDs }),
        expiresAt: lease.expiresAt,
      } as Parameters<Context["storage"]["set"]>[1],
    );
    return { applied: true, sessionID: lease.sessionID };
  });
}

/**
 * Unregister leaves a bounded tombstone carrying the newest known revision, so
 * an older delayed register/heartbeat cannot restore the closed client.
 */
export async function removePresence(
  ctx: Context,
  instanceID: string,
  revision: number | undefined,
  now: number,
): Promise<PresenceWriteResult> {
  return withPresenceLock(instanceID, async () => {
    const current = await readStoredPresence(ctx, instanceID);
    if (!unregisterAllowed(revision, current, now)) {
      return { applied: false, sessionID: current?.sessionID ?? null };
    }
    const nextRevision =
      revision !== undefined && (current?.revision === undefined || revision > current.revision)
        ? revision
        : current?.revision;
    await ctx.storage.set(
      presenceStorageKey(instanceID),
      {
        version: PRESENCE_VERSION,
        instanceID,
        tombstone: true,
        sessionID: null,
        ...(nextRevision === undefined ? {} : { revision: nextRevision }),
        expiresAt: now + PRESENCE_TOMBSTONE_MS,
      } as Parameters<Context["storage"]["set"]>[1],
    );
    return { applied: true, sessionID: null };
  });
}

/** Expired cleanup rechecks under the lock so a refreshed lease is never removed. */
export async function purgePresence(
  ctx: Context,
  instanceID: string,
  now: number,
): Promise<void> {
  await withPresenceLock(instanceID, async () => {
    const current = await readStoredPresence(ctx, instanceID);
    if (current && current.expiresAt <= now) {
      await ctx.storage.remove(presenceStorageKey(instanceID));
    }
  });
}

export async function connectedSessionIDs(ctx: Context, now: number): Promise<Set<string>> {
  const sessions = new Set<string>();
  for (const lease of (await readPresence(ctx, now)).values()) {
    // A snapshot, including an empty one, is authoritative over the legacy route.
    if (lease.sessionIDs !== undefined) {
      for (const sessionID of lease.sessionIDs) sessions.add(sessionID);
    } else if (lease.sessionID !== null) {
      sessions.add(lease.sessionID);
    }
  }
  return sessions;
}

export async function isSessionConnected(
  ctx: Context,
  now: number,
  sessionID: string,
): Promise<boolean> {
  return (await connectedSessionIDs(ctx, now)).has(sessionID);
}
