import { MAX_PRESENCE_INSTANCES, PRESENCE_LEASE_MS } from "../rpc.js";
import { FULL_SESSION_ID, INSTANCE_ID, PRESENCE_KEY, PRESENCE_VERSION } from "./constants.js";
import type { Context, PresenceLease } from "./model.js";

function trimPresence(leases: Map<string, PresenceLease>): void {
  if (leases.size <= MAX_PRESENCE_INSTANCES) return;
  const excess = [...leases.entries()]
    .sort((left, right) => left[1].expiresAt - right[1].expiresAt)
    .slice(0, leases.size - MAX_PRESENCE_INSTANCES);
  for (const [instanceID] of excess) leases.delete(instanceID);
}

/**
 * Storage is shared across plugin loads, unlike module state.
 * shortcut: the host exposes no compare-and-swap; concurrent read-modify-write can lose a lease until the next heartbeat.
 */
export async function readPresence(ctx: Context, now: number): Promise<Map<string, PresenceLease>> {
  const value = await ctx.storage.get(PRESENCE_KEY);
  const leases = new Map<string, PresenceLease>();
  if (!value || typeof value !== "object" || Array.isArray(value)) return leases;
  const state = value as Record<string, unknown>;
  if (state.version !== PRESENCE_VERSION) return leases;
  const raw = state.leases;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return leases;
  // Small tolerance covers clock origin differences between independently loaded modules.
  const limit = now + PRESENCE_LEASE_MS + 5_000;
  // Persisted state is plugin-owned, but bound the scan so corruption cannot grow work without limit.
  for (const [instanceID, entry] of Object.entries(raw).slice(0, MAX_PRESENCE_INSTANCES * 2)) {
    if (leases.size >= MAX_PRESENCE_INSTANCES) break;
    if (!INSTANCE_ID.test(instanceID)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const sessionID = record.sessionID;
    if (sessionID !== null && (typeof sessionID !== "string" || !FULL_SESSION_ID.test(sessionID))) {
      continue;
    }
    const expiresAt = record.expiresAt;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) continue;
    // Reject past and implausibly future deadlines so corrupt data cannot create an immortal lease.
    if (expiresAt <= now || expiresAt > limit) continue;
    leases.set(instanceID, { sessionID, expiresAt });
  }
  trimPresence(leases);
  return leases;
}

export async function writePresence(ctx: Context, leases: Map<string, PresenceLease>): Promise<void> {
  if (leases.size === 0) {
    await ctx.storage.remove(PRESENCE_KEY);
    return;
  }
  trimPresence(leases);
  await ctx.storage.set(
    PRESENCE_KEY,
    { version: PRESENCE_VERSION, leases: Object.fromEntries(leases) } as Parameters<Context["storage"]["set"]>[1],
  );
}

export async function connectedSessionIDs(ctx: Context, now: number): Promise<Set<string>> {
  const sessions = new Set<string>();
  for (const lease of (await readPresence(ctx, now)).values()) {
    if (lease.sessionID !== null) sessions.add(lease.sessionID);
  }
  return sessions;
}
