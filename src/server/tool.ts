import { MAX_SUMMARY_CHARS, MAX_TASK_CHARS } from "../rpc.js";
import { ACTIONS, type Action } from "./constants.js";
import {
  formatActivityResult,
  formatAskResult,
  formatPending,
  formatQueued,
  formatReplyResult,
  formatSessionList,
  formatSessionStatus,
} from "./format.js";
import type { Context, Origin } from "./model.js";
import type { SessionCommsService } from "./service.js";
import { currentDirectory, loadAliases } from "./sessions.js";
import {
  SessionCommsError,
  askTimeout,
  boundedText,
  optionalBoolean,
  optionalString,
  parseAttachments,
  quote,
  requiredText,
} from "./util.js";

export async function runToolAction(
  ctx: Context,
  raw: unknown,
  sessionID: string,
  origin: Origin = {},
  service: SessionCommsService,
  signal?: AbortSignal,
): Promise<string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SessionCommsError("Tool input must be an object.");
  const input = raw as Record<string, unknown>;
  if ("from" in input) throw new SessionCommsError("The sender is resolved from the current session. Do not supply from.");

  const action = input.action;
  if (typeof action !== "string" || !ACTIONS.includes(action as Action)) {
    throw new SessionCommsError(`Unknown action. Use one of: ${ACTIONS.join(", ")}.`);
  }
  const directory = optionalString(input.directory, "directory");
  if (directory !== undefined && !directory) throw new SessionCommsError("directory must not be empty.");
  if (
    directory !== undefined &&
    !(action === "list" || action === "send" || action === "ask" || action === "handover")
  ) {
    throw new SessionCommsError(
      action === "list-cwd"
        ? "list-cwd does not accept directory. Use list with directory."
        : `Action ${action} does not accept directory.`,
    );
  }
  const connectedOnly = optionalBoolean(input.connectedOnly, "connectedOnly");
  if (connectedOnly !== undefined && action !== "list" && action !== "list-cwd") {
    throw new SessionCommsError(`Action ${action} does not accept connectedOnly.`);
  }
  const aliases = await loadAliases(ctx);

  switch (action as Action) {
    case "list": {
      const sessions = (await service.list(directory, undefined, connectedOnly ?? true)).filter(
        (session) => session.id !== sessionID,
      );
      return formatSessionList(sessions, aliases, await service.activities());
    }
    case "list-cwd": {
      if (directory) throw new SessionCommsError("list-cwd does not accept directory. Use list with directory.");
      const sessions = (
        await service.list(await currentDirectory(ctx, sessionID), undefined, connectedOnly ?? true)
      ).filter((session) => session.id !== sessionID);
      return formatSessionList(sessions, aliases, await service.activities());
    }
    case "activity": {
      if (input.to !== undefined) {
        throw new SessionCommsError("activity does not accept to. It updates only the current session.");
      }
      if ("sessionID" in input) {
        throw new SessionCommsError("activity does not accept sessionID. It updates only the current session.");
      }
      const result = await service.setActivity(sessionID, optionalString(input.text, "text"));
      return formatActivityResult(sessionID, result);
    }
    case "status": {
      const to = optionalString(input.to, "to");
      const status = await service.status(sessionID, to);
      return formatSessionStatus(status.session, aliases, status.receipts);
    }
    case "pending": {
      const pending = await service.pending(sessionID);
      return formatPending(pending.outgoing, pending.incoming);
    }
    case "send": {
      const to = optionalString(input.to, "to");
      if (!to?.trim()) throw new SessionCommsError("Target session is required.");
      const { request, target } = await service.send(
        {
          sessionID,
          target: to,
          text: requiredText(input.text),
          attachments: parseAttachments(input.attachments),
          ...(directory ? { directory } : {}),
        },
        { ...origin, via: "tool" },
      );
      return formatQueued(target, "message", request.id);
    }
    case "ask": {
      const to = optionalString(input.to, "to");
      if (!to?.trim()) throw new SessionCommsError("Target session is required.");
      const { result, target } = await service.ask(
        {
          sessionID,
          target: to,
          text: requiredText(input.text),
          attachments: parseAttachments(input.attachments),
          timeoutMs: askTimeout(input.timeoutMs),
          ...(signal === undefined ? {} : { signal }),
          ...(directory ? { directory } : {}),
        },
        { ...origin, via: "tool" },
      );
      return formatAskResult(result, target);
    }
    case "reply": {
      const replyTo = optionalString(input.replyTo, "replyTo");
      if (!replyTo?.trim()) throw new SessionCommsError("replyTo is required for a reply.");
      const { request, delivered } = await service.reply(
        {
          sessionID,
          replyTo,
          text: requiredText(input.text),
          attachments: parseAttachments(input.attachments),
        },
        { ...origin, via: "tool" },
      );
      return formatReplyResult(request, delivered);
    }
    case "acknowledge": {
      const replyTo = optionalString(input.replyTo, "replyTo");
      if (!replyTo?.trim()) throw new SessionCommsError("replyTo is required for an acknowledgment.");
      const { request, duplicate } = await service.acknowledge(
        { sessionID, replyTo },
        { ...origin, via: "tool" },
      );
      return `Acknowledged request ${quote(request.id)}${duplicate ? " (already acknowledged)" : ""}. This receipt confirms observation only.`;
    }
    case "cancel": {
      const replyTo = optionalString(input.replyTo, "replyTo");
      if (!replyTo?.trim()) throw new SessionCommsError("replyTo is required for cancellation.");
      const { request, noticeDelivered, duplicate } = await service.cancel(
        { sessionID, replyTo },
        { ...origin, via: "tool" },
      );
      const state = request.state;
      return [
        `Cancellation request ${duplicate ? "was already recorded" : "recorded"} for ${quote(request.id)}.`,
        `Actual effect: retracted=false state=${state} noticeDelivered=${noticeDelivered} (queue admission only).`,
        "The SDK cannot retract admitted input and does not expose per-item cancellation.",
      ].join(" ");
    }
    case "handover": {
      const to = optionalString(input.to, "to");
      if (!to?.trim()) throw new SessionCommsError("Target session is required.");
      const { request, target } = await service.handover(
        {
          sessionID,
          target: to,
          summary: boundedText(input.summary, "Handover summary", MAX_SUMMARY_CHARS),
          ...(input.task === undefined
            ? {}
            : { task: boundedText(input.task, "Handover task", MAX_TASK_CHARS) }),
          attachments: parseAttachments(input.attachments),
          ...(directory ? { directory } : {}),
        },
        { ...origin, via: "tool" },
      );
      return formatQueued(target, "handover", request.id);
    }
  }
  throw new SessionCommsError(`Unknown action: ${quote(String(action))}.`);
}
