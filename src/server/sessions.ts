import {
  ALIAS_KEY_PREFIX,
  ALIAS_PATTERN,
  FULL_SESSION_ID,
  LEGACY_ALIAS_KEY,
  MAX_PAGES,
  PAGE_LIMIT,
} from "./constants.js";
import type {
  AliasRecord,
  Aliases,
  Context,
  ResolveOptions,
  SessionFilter,
  SessionSummary,
} from "./model.js";
import { SessionCommsError, quote } from "./util.js";
import type { RosterEntry } from "../rpc.js";

export async function loadAliases(ctx: Context): Promise<Aliases> {
  const value = await ctx.storage.get(LEGACY_ALIAS_KEY);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const aliases: Aliases = {};
  for (const [name, target] of Object.entries(value)) {
    if (typeof target === "string" && ALIAS_PATTERN.test(name)) aliases[name] = target;
  }
  return aliases;
}

export async function listSessions(ctx: Context, filter: SessionFilter = {}): Promise<SessionSummary[]> {
  const sessions: SessionSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await ctx.session.list({
      limit: PAGE_LIMIT,
      archived: filter.archived ?? false,
      cursor,
      ...(filter.directory ? { directory: filter.directory } : {}),
    });
    sessions.push(...(result.data as SessionSummary[]));
    const next = result.cursor?.next ?? undefined;
    if (!next) {
      return sessions.filter(
        (session) =>
          (!filter.directory || session.location.directory === filter.directory) &&
          (filter.archived === true ? Boolean(session.time.archived) : !session.time.archived),
      );
    }
    if (next === cursor) throw new SessionCommsError("Session pagination cursor repeated.");
    cursor = next;
  }
  throw new SessionCommsError(`Session pagination exceeded ${MAX_PAGES} pages.`);
}

function matches(sessions: SessionSummary[], raw: string): SessionSummary[] {
  const byID = sessions.find((session) => session.id === raw);
  if (byID) return [byID];

  const byTitle = sessions.filter((session) => session.title === raw);
  if (byTitle.length > 0) return byTitle;

  return sessions.filter((session) => session.id.startsWith(raw));
}

function describeMatches(sessions: SessionSummary[]): string {
  return sessions
    .map(
      (session) =>
        `id=${quote(session.id)} title=${session.title === undefined ? "null" : quote(session.title)}`,
    )
    .join(", ");
}

function checkTarget(session: SessionSummary, options: ResolveOptions): SessionSummary {
  if (options.directory && session.location.directory !== options.directory) {
    throw new SessionCommsError(
      `Target session ${quote(session.id)} is outside directory ${quote(options.directory)}.`,
    );
  }
  if (session.time.archived && !options.allowArchived) {
    throw new SessionCommsError(`Target session is archived and cannot receive messages: id=${quote(session.id)}.`);
  }
  return session;
}

async function resolveDirect(ctx: Context, id: string, options: ResolveOptions): Promise<SessionSummary> {
  return checkTarget(await currentSession(ctx, id), options);
}

/**
 * Resolve a full ID, a native session title, a unique ID prefix, or a legacy alias.
 * Native titles take precedence over legacy aliases so a title change wins cleanly.
 */
export async function resolveSession(
  ctx: Context,
  raw: string,
  options: ResolveOptions = {},
): Promise<SessionSummary> {
  const target = raw.trim();
  if (!target) throw new SessionCommsError("Target session is required.");
  const aliases = options.aliases ?? (await loadAliases(ctx));

  if (FULL_SESSION_ID.test(target)) return resolveDirect(ctx, target, options);

  const active = await listSessions(ctx, {
    archived: false,
    ...(options.directory ? { directory: options.directory } : {}),
  });

  const activeMatches = matches(active, target);
  if (activeMatches.length === 1) return checkTarget(activeMatches[0]!, options);
  if (activeMatches.length > 1) {
    throw new SessionCommsError(`Target ${quote(target)} is ambiguous. Matches: ${describeMatches(activeMatches)}.`);
  }

  const archived = await listSessions(ctx, {
    archived: true,
    ...(options.directory ? { directory: options.directory } : {}),
  });
  const archivedMatches = matches(archived, target);
  if (archivedMatches.length === 1) return checkTarget(archivedMatches[0]!, options);
  if (archivedMatches.length > 1) {
    throw new SessionCommsError(`Target ${quote(target)} is ambiguous. Matches: ${describeMatches(archivedMatches)}.`);
  }

  if (Object.hasOwn(aliases, target)) return resolveDirect(ctx, aliases[target]!, options);

  throw new SessionCommsError(`Target session not found: ${quote(target)}.`);
}

export function sessionState(session: SessionSummary): "idle" | "busy" | "archived" {
  if (session.time.archived) return "archived";
  const { busy, idle } = session.time;
  if (busy !== undefined && (idle === undefined || busy > idle)) return "busy";
  return "idle";
}

export function titleOf(session: SessionSummary): string {
  return session.title?.trim() || "(untitled)";
}

export function rosterEntry(session: SessionSummary, activity?: { readonly text: string; readonly updatedAt: number }): RosterEntry {
  return {
    id: session.id,
    title: session.title ?? null,
    directory: session.location.directory,
    state: sessionState(session),
    created: session.time.created,
    updated: session.time.updated,
    ...(session.time.busy === undefined ? {} : { busy: session.time.busy }),
    ...(session.time.idle === undefined ? {} : { idle: session.time.idle }),
    ...(session.time.archived === undefined ? {} : { archived: session.time.archived }),
    ...(activity === undefined
      ? {}
      : { activity: activity.text, activityUpdatedAt: activity.updatedAt }),
  };
}

export function senderOf(session: SessionSummary): {
  id: string;
  title: string;
  directory: string;
} {
  return {
    id: session.id,
    title: titleOf(session),
    directory: session.location.directory,
  };
}

export async function currentSession(ctx: Context, sessionID: string): Promise<SessionSummary> {
  return (await ctx.session.get({ sessionID })) as SessionSummary;
}

export async function currentDirectory(ctx: Context, sessionID: string): Promise<string> {
  try {
    return (await currentSession(ctx, sessionID)).location.directory;
  } catch {
    return ctx.location.directory;
  }
}

export async function senderSession(ctx: Context, sessionID: string): Promise<SessionSummary> {
  try {
    return await currentSession(ctx, sessionID);
  } catch {
    return { id: sessionID, time: { created: 0, updated: 0 }, location: { directory: ctx.location.directory } };
  }
}

export async function requireSession(ctx: Context, sessionID: string): Promise<SessionSummary> {
  if (!sessionID.trim()) throw new SessionCommsError("sessionID is required.");
  return currentSession(ctx, sessionID);
}

function aliasKey(sessionID: string): string {
  return `${ALIAS_KEY_PREFIX}${sessionID}`;
}

export async function readAliasRecord(ctx: Context, sessionID: string): Promise<AliasRecord | undefined> {
  const value = await ctx.storage.get(aliasKey(sessionID));
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.alias !== "string" || typeof record.previousTitle !== "string") return undefined;
  return { alias: record.alias, previousTitle: record.previousTitle };
}

export async function writeAliasRecord(ctx: Context, sessionID: string, record: AliasRecord): Promise<void> {
  await ctx.storage.set(aliasKey(sessionID), record as Parameters<Context["storage"]["set"]>[1]);
}

export async function removeAliasRecord(ctx: Context, sessionID: string): Promise<void> {
  await ctx.storage.remove(aliasKey(sessionID));
}
