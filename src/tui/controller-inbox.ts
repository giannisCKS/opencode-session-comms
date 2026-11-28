import { MAX_TEXT_CHARS } from "../rpc.js";
import type { PendingOutput, Receipt, ReplyInput, ReplyOutput, StagedImage } from "../rpc.js";
import type { ControllerHost } from "./controller-host.js";
import {
  kindLabel,
  receiptLine,
  requestRef,
  sanitizePeerText,
  shortRequestId,
} from "./display.js";
import { matchingOptions } from "./controller-picker.js";

const INCOMING_ACTIONABLE = new Set(["admitted", "acknowledged", "cancel-requested"]);
const OUTGOING_CANCELLABLE = new Set(["admitted", "acknowledged"]);

// Full identity, sanitized but not truncated: a confirmation must name exactly
// who receives the image.
function fullIdentity(value: string): string {
  return sanitizePeerText(value, Math.max(1, value.length));
}

function proposalsFor(
  pending: PendingOutput,
  requestId: string,
): ReadonlyArray<StagedImage> {
  return (pending.stagedImages ?? []).filter((entry) => entry.requestId === requestId);
}

function reportReply(host: ControllerHost, result: ReplyOutput): void {
  host.notify(
    result.delivered === "waiting-ask"
      ? `Reply handed to the waiting ask. ${requestRef(result.receipt)}.`
      : `Reply queued as a message. ${requestRef(result.receipt)}.`,
    "success",
  );
}

async function replyWithStagedImage(
  host: ControllerHost,
  self: string,
  receipt: Receipt,
  proposal: StagedImage,
): Promise<void> {
  // Clipboard attach is off here: the request's image is the only one allowed.
  const capture = host.beginReplyImageCapture(false);
  let text: string | undefined;
  let closed: Awaited<ReturnType<ControllerHost["endReplyImageCapture"]>>;
  try {
    text = await host.readText({
      title: "Reply with image",
      description:
        "The image and recipient for this request are fixed. Add optional reply text. Clipboard attach is off for this reply.",
      placeholder: "Optional reply text",
      max: MAX_TEXT_CHARS,
      required: false,
    });
  } finally {
    closed = await host.endReplyImageCapture(capture);
  }
  if (text === undefined || closed.disposed) return;
  if (host.deps.activeSession() !== self) {
    host.notify(
      "The active session changed while the reply was open. Nothing was sent.",
      "warning",
    );
    return;
  }
  if (host.isDisposed()) return;
  const input: ReplyInput = {
    sessionID: self,
    replyTo: receipt.requestId,
    text,
    stagedImageToken: proposal.token,
  };
  // A rejected or stale token fails the whole reply; never retry without it.
  reportReply(host, await host.deps.rpc.reply(input));
}

async function handleIncoming(
  host: ControllerHost,
  self: string,
  receipt: Receipt,
  proposals: ReadonlyArray<StagedImage>,
): Promise<void> {
  const action = await host.deps.dialog.select<string>({
    title: `${kindLabel(receipt.kind)} from ${sanitizePeerText(receipt.from, 40)}`,
    options: [
      {
        title: "Reply",
        value: "reply",
        description: "Send a reply correlated to this request.",
      },
      {
        title: "Acknowledge",
        value: "acknowledge",
        description: "Marks that you observed the request. Not completion.",
      },
    ],
  });
  if (action === undefined) return;

  if (action === "reply") {
    if (proposals.length > 1) {
      await host.deps.dialog.alert({
        title: "Reply",
        message: "More than one image is staged for this request, so nothing was sent.",
      });
      return;
    }
    const proposal = proposals[0];
    if (proposal !== undefined) {
      const lines = [
        "Include the image staged for this request in the reply?",
        `Recipient: ${fullIdentity(receipt.from)}`,
        `Original request: ${receipt.requestId}`,
        `Image: attachment ${proposal.imageIndex} of message ${fullIdentity(proposal.messageID)} (${fullIdentity(proposal.mime)})`,
        `Image label: ${
          proposal.fileName === undefined
            ? "only image in your current prompt"
            : sanitizePeerText(proposal.fileName, 120)
        }`,
      ];
      if (proposal.sourceText !== undefined) {
        lines.push(`Prompt excerpt: ${sanitizePeerText(proposal.sourceText, 120)}`);
      }
      lines.push("If the image is no longer available, the reply is refused and nothing is sent.");
      const confirmed = await host.deps.dialog.confirm({
        title: "Reply with image",
        message: lines.join("\n"),
        label: { confirm: "Attach image", cancel: "Skip staged image" },
      });
      if (confirmed === undefined) return;
      // The confirmation can outlive the controller or the session.
      if (host.isDisposed()) return;
      if (host.deps.activeSession() !== self) {
        host.notify(
          "The active session changed while the reply was open. Nothing was sent.",
          "warning",
        );
        return;
      }
      if (confirmed === true) {
        await replyWithStagedImage(host, self, receipt, proposal);
        return;
      }
    }
    const capture = host.beginReplyImageCapture();
    let text: string | undefined;
    let captureResult: Awaited<ReturnType<ControllerHost["endReplyImageCapture"]>> | undefined;
    try {
      text = await host.readText({
        title: "Reply",
        description:
          "The reply is correlated to this request. Alt+V attaches one clipboard image.",
        placeholder: "Reply text or Alt+V for an image",
        max: MAX_TEXT_CHARS,
        required: false,
      });
    } finally {
      captureResult = await host.endReplyImageCapture(capture);
    }
    if (text === undefined || captureResult === undefined || captureResult.disposed) return;
    if (host.deps.activeSession() !== self) {
      host.notify(
        "The active session changed while the reply was open. Nothing was sent.",
        "warning",
      );
      return;
    }
    if (captureResult.discardedPending) {
      host.notify(
        "Image capture was still running when the reply closed. Nothing was sent. Reopen the reply and attach the image again.",
        "warning",
      );
      return;
    }
    if (text.length === 0 && !captureResult.image) {
      await host.deps.dialog.alert({
        title: "Reply",
        message: "Reply text is required unless you attach one image. Nothing was sent.",
      });
      return;
    }
    // The teardown snapshot can be older than a dispose during this gap.
    if (host.isDisposed()) return;
    const result = await host.deps.rpc.reply({
      sessionID: self,
      replyTo: receipt.requestId,
      text,
      ...(captureResult.image === undefined ? {} : { image: captureResult.image.dataUrl }),
    });
    reportReply(host, result);
    return;
  }

  if (action === "acknowledge") {
    const confirmed = await host.deps.dialog.confirm({
      title: "Acknowledge request",
      message:
        "Acknowledge means you observed this request. It does not mean you completed it.",
      label: { confirm: "Acknowledge", cancel: "Cancel" },
    });
    if (confirmed !== true) return;
    const result = await host.deps.rpc.acknowledge({
      sessionID: self,
      replyTo: receipt.requestId,
    });
    host.notify(
      result.duplicate
        ? "Request was already acknowledged."
        : "Acknowledged: you observed the request. This is not completion.",
      "success",
    );
  }
}

export async function inboxFlow(host: ControllerHost, self: string): Promise<void> {
  const pending = await host.deps.rpc.pending({ sessionID: self });
  const incoming = pending.incoming.filter(
    (receipt) => receipt.to === self && INCOMING_ACTIONABLE.has(receipt.state),
  );
  if (incoming.length === 0) {
    host.notify("No incoming requests.", "info");
    return;
  }
  const selected = await host.deps.dialog.select<string>({
    title: "Incoming requests",
    placeholder: "Search requests",
    options: incoming.map((receipt) => ({
      title: `${kindLabel(receipt.kind)} from ${sanitizePeerText(receipt.from, 40)}`,
      value: receipt.requestId,
      description: `${receiptLine(receipt)} · ${new Date(receipt.createdAt).toISOString()}`,
    })),
    search: matchingOptions,
  });
  if (selected === undefined) return;
  const receipt = incoming.find((entry) => entry.requestId === selected);
  if (!receipt) return;
  await handleIncoming(host, self, receipt, proposalsFor(pending, receipt.requestId));
}

export async function cancelOutgoingFlow(
  host: ControllerHost,
  self: string,
): Promise<void> {
  const pending = await host.deps.rpc.pending({ sessionID: self });
  const cancellable = pending.outgoing.filter(
    (receipt) => receipt.from === self && OUTGOING_CANCELLABLE.has(receipt.state),
  );
  if (cancellable.length === 0) {
    host.notify("No outgoing requests can be cancelled.", "info");
    return;
  }
  const selected = await host.deps.dialog.select<string>({
    title: "Cancel an outgoing request",
    placeholder: "Search outgoing requests",
    options: cancellable.map((receipt) => ({
      title: `${kindLabel(receipt.kind)} to ${sanitizePeerText(receipt.to, 40)}`,
      value: receipt.requestId,
      description: `${receiptLine(receipt)} · ${new Date(receipt.createdAt).toISOString()}`,
    })),
    search: matchingOptions,
  });
  if (selected === undefined) return;
  const receipt = cancellable.find((entry) => entry.requestId === selected);
  if (!receipt) return;

  const confirmed = await host.deps.dialog.confirm({
    title: "Request cancellation",
    message: `Send a cancellation request for ${kindLabel(receipt.kind)} ${shortRequestId(receipt.requestId)}? This records a request only. It cannot retract the request or undo work already delivered.`,
    label: { confirm: "Request cancellation", cancel: "Keep request" },
  });
  if (confirmed !== true) return;

  const result = await host.deps.rpc.cancel({ sessionID: self, replyTo: receipt.requestId });
  if (result.duplicate) {
    host.notify(
      `Cancellation was already requested. retracted=false. ${requestRef(result.receipt)}.`,
      "warning",
    );
    return;
  }
  if (!result.noticeDelivered) {
    host.notify(
      `Cancellation recorded locally but no notice was sent. The request may already be handled. retracted=false. ${requestRef(result.receipt)}.`,
      "warning",
    );
    return;
  }
  host.notify(
    `Cancellation request sent. retracted=false. Work already delivered cannot be undone. ${requestRef(result.receipt)}.`,
    "warning",
  );
}

export async function receiptsFlow(host: ControllerHost, self: string): Promise<void> {
  const pending = await host.deps.rpc.pending({ sessionID: self });
  const outgoing = pending.outgoing;
  if (outgoing.length === 0) {
    host.notify("No outgoing requests.", "info");
    return;
  }
  const shown = outgoing.slice(-10);
  const lines = shown.map(
    (receipt: Receipt) =>
      `${receiptLine(receipt)} · to ${sanitizePeerText(receipt.to, 40)}`,
  );
  const more =
    outgoing.length > shown.length
      ? `\n\nShowing the last ${shown.length} of ${outgoing.length}.`
      : "";
  await host.deps.dialog.alert({
    title: "Session Comms receipts",
    message: `${lines.join("\n")}${more}\n\nStates show queue admission and explicit peer actions only. They do not prove the peer processed the request.`,
  });
}
