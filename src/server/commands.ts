import {
  formatPending,
  formatQueued,
  formatReplyResult,
  formatSessionList,
  formatSessionStatus,
} from "./format.js";
import type { Context } from "./model.js";
import { loadAliases, senderSession } from "./sessions.js";
import type { SessionCommsService } from "./service.js";
import { SessionCommsError, parseTargetAndText, quote } from "./util.js";

export async function commandSend(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  text: string,
): Promise<void> {
  const { target, body } = parseTargetAndText(text);
  const session = await senderSession(ctx, sessionID);
  const { request, target: recipient } = await service.send(
    { sessionID, target, text: body, attachments: [] },
    { ...(session.agent ? { agent: session.agent } : {}), via: "command" },
  );
  await ctx.session.synthetic({
    sessionID,
    text: formatQueued(recipient, "message", request.id),
    resume: false,
  });
}

export async function commandReply(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  text: string,
): Promise<void> {
  const { target, body } = parseTargetAndText(text);
  const session = await senderSession(ctx, sessionID);
  const { request, delivered } = await service.reply(
    { sessionID, replyTo: target, text: body, attachments: [] },
    { ...(session.agent ? { agent: session.agent } : {}), via: "command" },
  );
  await ctx.session.synthetic({ sessionID, text: formatReplyResult(request, delivered), resume: false });
}

export async function commandList(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  directory: string | undefined,
): Promise<void> {
  const aliases = await loadAliases(ctx);
  const sessions = await service.list(directory, undefined);
  await ctx.session.synthetic({ sessionID, text: formatSessionList(sessions, aliases), resume: false });
}

export async function commandStatus(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  target: string | undefined,
): Promise<void> {
  const aliases = await loadAliases(ctx);
  const status = await service.status(sessionID, target);
  await ctx.session.synthetic({
    sessionID,
    text: formatSessionStatus(status.session, aliases, status.receipts),
    resume: false,
  });
}

export async function commandName(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  arg: string,
): Promise<void> {
  const trimmed = arg.trim();
  const clear = trimmed === "--clear" || trimmed === "clear";
  const result = await service.name(
    clear
      ? { sessionID, clear: true }
      : trimmed
        ? { sessionID, alias: trimmed }
        : { sessionID },
    { via: "command" },
  );
  const text = result.alias
    ? `Alias set: ${quote(result.alias)} -> ${quote(sessionID)}`
    : result.title === null
      ? "Current session has no alias."
      : `Current session has no alias. Title: ${quote(result.title)}`;
  await ctx.session.synthetic({ sessionID, text, resume: false });
}

export async function commandNotice(
  ctx: Context,
  service: SessionCommsService,
  sessionID: string,
  arg: string,
  action: "acknowledge" | "cancel" | "pending",
): Promise<void> {
  const target = arg.trim();
  if (action === "pending") {
    const pending = await service.pending(sessionID);
    await ctx.session.synthetic({
      sessionID,
      text: formatPending(pending.outgoing, pending.incoming),
      resume: false,
    });
    return;
  }
  if (!target) throw new SessionCommsError(`Use: /session-comms-${action} <request-id>.`);
  if (action === "acknowledge") {
    const { request, duplicate } = await service.acknowledge(
      { sessionID, replyTo: target },
      { via: "command" },
    );
    await ctx.session.synthetic({
      sessionID,
      text: `Acknowledged request ${quote(request.id)}${duplicate ? " (already acknowledged)" : ""}.`,
      resume: false,
    });
    return;
  }
  const { request, noticeDelivered, duplicate } = await service.cancel(
    { sessionID, replyTo: target },
    { via: "command" },
  );
  await ctx.session.synthetic({
    sessionID,
    text: `Cancellation request ${duplicate ? "was already recorded" : "recorded"} for ${quote(request.id)}. retracted=false state=${request.state} noticeDelivered=${noticeDelivered} (queue admission only).`,
    resume: false,
  });
}
