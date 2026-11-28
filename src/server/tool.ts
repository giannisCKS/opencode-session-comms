import { MAX_SUMMARY_CHARS, MAX_TASK_CHARS } from "../rpc.js";
import { ACTIONS, MESSAGE_ID, type Action } from "./constants.js";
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
  optionalNumber,
  optionalString,
  parseAttachments,
  quote,
  requiredText,
} from "./util.js";

function positiveImageIndex(value: unknown): number | undefined {
  const imageIndex = optionalNumber(value, "imageIndex");
  if (imageIndex === undefined) return undefined;
  if (!Number.isInteger(imageIndex) || imageIndex < 1) {
    throw new SessionCommsError("imageIndex must be a positive integer (1-based attachment index).");
  }
  return imageIndex;
}

function receivedImageHandle(value: unknown): string | undefined {
  const messageID = optionalString(value, "receivedImage");
  if (messageID === undefined) return undefined;
  if (!messageID || !MESSAGE_ID.test(messageID)) {
    throw new SessionCommsError(
      "receivedImage must be the exact native message ID of an image received through Session Comms.",
    );
  }
  return messageID;
}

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
  if (input.imageIndex !== undefined && action !== "reply" && action !== "send") {
    throw new SessionCommsError(`Action ${action} does not accept imageIndex.`);
  }
  if (input.receivedImage !== undefined && action !== "reply" && action !== "send") {
    throw new SessionCommsError(`Action ${action} does not accept receivedImage.`);
  }
  if (input.requestImage !== undefined && action !== "ask") {
    throw new SessionCommsError(`Action ${action} does not accept requestImage.`);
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
      const imageIndex = positiveImageIndex(input.imageIndex);
      const receivedImage = receivedImageHandle(input.receivedImage);
      if (imageIndex !== undefined && receivedImage !== undefined) {
        throw new SessionCommsError("Use either imageIndex or receivedImage, not both.");
      }
      if (imageIndex !== undefined || receivedImage !== undefined) {
        if (parseAttachments(input.attachments).length > 0) {
          throw new SessionCommsError("An image send does not accept attachments; the image comes from the current user prompt or a received image.");
        }
        const text = optionalString(input.text, "text");
        if (signal?.aborted) throw new SessionCommsError("Image send was aborted.");
        const { request, target } = await service.sendImage(
          {
            sessionID,
            target: to,
            ...(imageIndex === undefined ? {} : { imageIndex }),
            ...(receivedImage === undefined ? {} : { receivedImage }),
            ...(text === undefined ? {} : { text }),
            ...(directory ? { directory } : {}),
            ...(signal === undefined ? {} : { signal }),
          },
          { ...origin, via: "tool" },
        );
        return `${formatQueued(target, "message", request.id)} ${
          receivedImage === undefined
            ? "An image authorized by the current user prompt was included."
            : "A received Session Comms image was forwarded."
        }`;
      }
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
      const requestImage = optionalBoolean(input.requestImage, "requestImage");
      const { result, target } = await service.ask(
        {
          sessionID,
          target: to,
          text: requiredText(input.text),
          attachments: parseAttachments(input.attachments),
          timeoutMs: askTimeout(input.timeoutMs),
          ...(requestImage === true ? { requestImage: true } : {}),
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
      const imageIndex = positiveImageIndex(input.imageIndex);
      const receivedImage = receivedImageHandle(input.receivedImage);
      if (imageIndex !== undefined && receivedImage !== undefined) {
        throw new SessionCommsError("Use either imageIndex or receivedImage, not both.");
      }
      if (receivedImage !== undefined) {
        if (parseAttachments(input.attachments).length > 0) {
          throw new SessionCommsError("A received image reply does not accept attachments.");
        }
        const text = optionalString(input.text, "text");
        if (signal?.aborted) throw new SessionCommsError("Image reply was aborted.");
        const { request, delivered } = await service.reply(
          {
            sessionID,
            replyTo,
            text: text ?? "",
            attachments: [],
            receivedImage,
            ...(signal === undefined ? {} : { signal }),
          },
          { ...origin, via: "tool" },
        );
        return `${formatReplyResult(request, delivered)} A received Session Comms image was included.`;
      }
      if (imageIndex !== undefined) {
        if (input.text !== undefined) {
          if (typeof input.text !== "string") throw new SessionCommsError("text must be a string.");
          if (input.text.trim()) {
            throw new SessionCommsError(
              "An image reply proposal does not accept text. Add text in the Reply dialog.",
            );
          }
        }
        if (parseAttachments(input.attachments).length > 0) {
          throw new SessionCommsError(
            "An image reply proposal does not accept attachments. Add text in the Reply dialog.",
          );
        }
        if (signal?.aborted) throw new SessionCommsError("Image reply staging was aborted.");
        const auto = await service.replyAuthorizedImage(
          {
            sessionID,
            replyTo,
            imageIndex,
            ...(signal === undefined ? {} : { signal }),
          },
          { ...origin, via: "tool" },
        );
        if (auto) {
          return `${formatReplyResult(auto.request, auto.delivered)} An image marked shareable by the current user prompt was included.`;
        }
        const { request } = await service.stageReplyImage(
          {
            sessionID,
            replyTo,
            imageIndex,
            ...(signal === undefined ? {} : { signal }),
          },
          { ...origin, via: "tool" },
        );
        return `Image reply staged for request ${quote(request.id)}. The image was not sent. Open the Reply dialog for this session to review and send it; you may add text there. Staging does not authorize or queue delivery.`;
      }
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
