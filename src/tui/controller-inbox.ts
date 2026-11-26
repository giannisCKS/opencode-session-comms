import { MAX_TEXT_CHARS } from "../rpc.js";
import type { Receipt } from "../rpc.js";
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

async function handleIncoming(
  host: ControllerHost,
  self: string,
  receipt: Receipt,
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
    const text = await host.readText({
      title: "Reply",
      description: "The reply is correlated to this request.",
      placeholder: "Reply text",
      max: MAX_TEXT_CHARS,
      required: true,
    });
    if (!text) return;
    const result = await host.deps.rpc.reply({
      sessionID: self,
      replyTo: receipt.requestId,
      text,
    });
    host.notify(
      result.delivered === "waiting-ask"
        ? `Reply handed to the waiting ask. ${requestRef(result.receipt)}.`
        : `Reply queued as a message. ${requestRef(result.receipt)}.`,
      "success",
    );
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
  await handleIncoming(host, self, receipt);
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
