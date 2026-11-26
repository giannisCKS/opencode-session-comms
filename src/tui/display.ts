import type { Receipt, RequestKind, RosterEntry } from "../rpc.js";

// C0/C1 controls and bidirectional overrides can rewrite terminal layout or spoof text.
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function sanitizePeerText(value: string, max = 120): string {
  const limit = Math.max(1, max);
  const collapsed = value.replace(UNSAFE_DISPLAY, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "(untitled)";
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}

export function peerTitle(entry: RosterEntry): string {
  return entry.title ? sanitizePeerText(entry.title, 80) : "(untitled session)";
}

export function peerDetail(entry: RosterEntry, formatPath: (value: string) => string): string {
  return `${entry.state} · ${sanitizePeerText(formatPath(entry.directory), 120)}`;
}

export function shortRequestId(requestID: string): string {
  return requestID.length <= 12 ? requestID : requestID.slice(-8);
}

export function requestRef(receipt: Receipt): string {
  return `request ${shortRequestId(receipt.requestId)} state=${receipt.state}`;
}

export function kindLabel(kind: RequestKind): string {
  if (kind === "ask") return "Ask";
  if (kind === "handover") return "Handover";
  return "Message";
}

export function receiptLine(receipt: Receipt): string {
  const parts = [kindLabel(receipt.kind), shortRequestId(receipt.requestId), `state=${receipt.state}`];
  if (receipt.failure !== undefined) parts.push(`failure=${sanitizePeerText(receipt.failure, 80)}`);
  else if (receipt.replyPreview !== undefined) {
    parts.push(`reply=${sanitizePeerText(receipt.replyPreview, 60)}`);
  }
  return parts.join(" · ");
}

function rawMessage(error: unknown): string | undefined {
  if (typeof error === "string" && error.trim()) return error;
  if (!error || typeof error !== "object") return undefined;
  const record = error as { message?: unknown; data?: unknown };
  if (typeof record.message === "string" && record.message.trim()) return record.message;
  const data = record.data;
  if (data && typeof data === "object") {
    const nested = (data as { message?: unknown }).message;
    if (typeof nested === "string" && nested.trim()) return nested;
  }
  return undefined;
}

export function describeError(error: unknown): string {
  const message = rawMessage(error) ?? "Unknown error.";
  const collapsed = message.replace(UNSAFE_DISPLAY, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "Unknown error.";
  return collapsed.length > 400 ? `${collapsed.slice(0, 399)}…` : collapsed;
}

export function isPermissionError(error: unknown): boolean {
  return /permission|denied|rejected|not allowed/i.test(describeError(error));
}
