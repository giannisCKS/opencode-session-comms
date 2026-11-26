import { MAX_ACTIVITIES, MAX_ACTIVITY_CHARS } from "../rpc.js";
import { ACTIVITY_KEY_PREFIX, ACTIVITY_SESSION_ID, ACTIVITY_VERSION } from "./constants.js";
import type { Activity, Context } from "./model.js";

export function activityKey(sessionID: string): string {
  return `${ACTIVITY_KEY_PREFIX}${sessionID}`;
}

export function parseActivity(key: string, value: unknown): Activity | undefined {
  if (!key.startsWith(ACTIVITY_KEY_PREFIX)) return undefined;
  const sessionID = key.slice(ACTIVITY_KEY_PREFIX.length);
  if (!ACTIVITY_SESSION_ID.test(sessionID)) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== ACTIVITY_VERSION || record.sessionID !== sessionID) return undefined;
  if (typeof record.text !== "string" || !record.text || record.text.length > MAX_ACTIVITY_CHARS) {
    return undefined;
  }
  if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt) || record.updatedAt <= 0) {
    return undefined;
  }
  return { sessionID, text: record.text, updatedAt: record.updatedAt };
}

/** Per-session keys keep activity independent from presence and avoid one shared read-modify-write document. */
export async function loadActivities(ctx: Context): Promise<Map<string, Activity>> {
  const result = await ctx.storage.scan({ prefix: ACTIVITY_KEY_PREFIX, limit: MAX_ACTIVITIES });
  const activities = new Map<string, Activity>();
  for (const entry of result.entries) {
    const activity = parseActivity(entry.key, entry.value);
    if (activity) activities.set(activity.sessionID, activity);
  }
  return activities;
}

/** Keeps the newest 200 session records by removing the oldest records before a new session is added. */
export async function pruneActivities(ctx: Context, sessionID: string): Promise<void> {
  const result = await ctx.storage.scan({
    prefix: ACTIVITY_KEY_PREFIX,
    limit: MAX_ACTIVITIES * 2,
  });
  const excess = result.entries.length - (MAX_ACTIVITIES - 1);
  if (excess <= 0) return;
  const oldest = result.entries
    .map((entry) => parseActivity(entry.key, entry.value))
    .filter((activity): activity is Activity => activity !== undefined)
    .sort((left, right) => left.updatedAt - right.updatedAt);
  // shortcut: a pre-corrupted store above 400 records is trimmed incrementally; normal writes never exceed 200.
  for (const activity of oldest.slice(0, excess)) {
    if (activity.sessionID !== sessionID) {
      await ctx.storage.remove(activityKey(activity.sessionID));
    }
  }
}
