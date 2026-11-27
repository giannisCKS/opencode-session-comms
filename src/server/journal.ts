import { JOURNAL_KEY_PREFIX, JOURNAL_VERSION, MESSAGE_ID, PENDING_ACTIONS, PREVIEW_CHARS, RECEIPT_STATES, REQUEST_ID, SESSION_REF } from "./constants.js";
import type { JournalRecord, RequestRecord } from "./model.js";
import type { PendingAction } from "./constants.js";

export function journalKey(requestID: string): string {
  return `${JOURNAL_KEY_PREFIX}${requestID}`;
}

export function journalOf(request: RequestRecord): JournalRecord {
  return {
    version: JOURNAL_VERSION,
    id: request.id,
    kind: request.kind,
    from: request.from,
    to: request.to,
    createdAt: request.createdAt,
    state: request.state,
    ...(request.messageID === undefined ? {} : { messageID: request.messageID }),
    ...(request.pending === undefined ? {} : { pending: request.pending }),
    ...(request.uncertain === undefined ? {} : { uncertain: request.uncertain }),
    ...(request.admissionID === undefined ? {} : { admissionID: request.admissionID }),
    ...(request.acknowledgedAt === undefined ? {} : { acknowledgedAt: request.acknowledgedAt }),
    ...(request.repliedAt === undefined ? {} : { repliedAt: request.repliedAt }),
    ...(request.cancelRequestedAt === undefined
      ? {}
      : { cancelRequestedAt: request.cancelRequestedAt }),
    ...(request.replyPreview === undefined ? {} : { replyPreview: request.replyPreview }),
    ...(request.failure === undefined ? {} : { failure: request.failure.slice(0, 2000) }),
  };
}

function journalAction(value: unknown): PendingAction | undefined {
  return typeof value === "string" && (PENDING_ACTIONS as readonly string[]).includes(value)
    ? (value as PendingAction)
    : undefined;
}

function journalTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Rejects malformed or foreign records instead of trusting persisted identity. */
export function parseJournal(key: string, value: unknown): JournalRecord | undefined {
  if (!key.startsWith(JOURNAL_KEY_PREFIX)) return undefined;
  const id = key.slice(JOURNAL_KEY_PREFIX.length);
  if (!REQUEST_ID.test(id)) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== JOURNAL_VERSION || record.id !== id) return undefined;
  if (record.kind !== "message" && record.kind !== "ask" && record.kind !== "handover") {
    return undefined;
  }
  if (typeof record.from !== "string" || !SESSION_REF.test(record.from)) return undefined;
  if (typeof record.to !== "string" || !SESSION_REF.test(record.to)) return undefined;
  if (typeof record.state !== "string" || !(RECEIPT_STATES as readonly string[]).includes(record.state)) {
    return undefined;
  }
  const createdAt = journalTime(record.createdAt);
  if (createdAt === undefined) return undefined;
  if (record.pending !== undefined && journalAction(record.pending) === undefined) return undefined;
  if (record.uncertain !== undefined && journalAction(record.uncertain) === undefined) return undefined;
  if (record.admissionID !== undefined && (typeof record.admissionID !== "string" || !record.admissionID.trim())) {
    return undefined;
  }
  if (record.messageID !== undefined && (typeof record.messageID !== "string" || !MESSAGE_ID.test(record.messageID))) {
    return undefined;
  }
  const acknowledgedAt = record.acknowledgedAt === undefined ? undefined : journalTime(record.acknowledgedAt);
  const repliedAt = record.repliedAt === undefined ? undefined : journalTime(record.repliedAt);
  const cancelRequestedAt =
    record.cancelRequestedAt === undefined ? undefined : journalTime(record.cancelRequestedAt);
  if (
    (record.acknowledgedAt !== undefined && acknowledgedAt === undefined) ||
    (record.repliedAt !== undefined && repliedAt === undefined) ||
    (record.cancelRequestedAt !== undefined && cancelRequestedAt === undefined)
  ) {
    return undefined;
  }
  if (
    record.replyPreview !== undefined &&
    (typeof record.replyPreview !== "string" || record.replyPreview.length > PREVIEW_CHARS + 1)
  ) {
    return undefined;
  }
  if (record.failure !== undefined && (typeof record.failure !== "string" || record.failure.length > 2000)) {
    return undefined;
  }
  return {
    version: JOURNAL_VERSION,
    id,
    kind: record.kind,
    from: record.from,
    to: record.to,
    createdAt,
    state: record.state as JournalRecord["state"],
    ...(record.messageID === undefined ? {} : { messageID: record.messageID as string }),
    ...(record.pending === undefined ? {} : { pending: journalAction(record.pending) as PendingAction }),
    ...(record.uncertain === undefined
      ? {}
      : { uncertain: journalAction(record.uncertain) as PendingAction }),
    ...(record.admissionID === undefined ? {} : { admissionID: record.admissionID as string }),
    ...(acknowledgedAt === undefined ? {} : { acknowledgedAt }),
    ...(repliedAt === undefined ? {} : { repliedAt }),
    ...(cancelRequestedAt === undefined ? {} : { cancelRequestedAt }),
    ...(record.replyPreview === undefined ? {} : { replyPreview: record.replyPreview as string }),
    ...(record.failure === undefined ? {} : { failure: record.failure as string }),
  };
}

/** A persisted intent means the queue call may have started. Report unknown, never replay. */
// Plugin.Context 2.2.7 exposes no inbox read, so an interrupted admission cannot be reconciled.
export function recover(record: JournalRecord): RequestRecord {
  const interrupted = record.pending ?? record.uncertain;
  return {
    id: record.id,
    kind: record.kind,
    from: record.from,
    to: record.to,
    text: "",
    attachments: [],
    createdAt: record.createdAt,
    state: interrupted ? "uncertain" : record.state,
    ...(record.messageID === undefined ? {} : { messageID: record.messageID }),
    ...(record.admissionID === undefined ? {} : { admissionID: record.admissionID }),
    ...(record.acknowledgedAt === undefined ? {} : { acknowledgedAt: record.acknowledgedAt }),
    ...(record.repliedAt === undefined ? {} : { repliedAt: record.repliedAt }),
    ...(record.cancelRequestedAt === undefined
      ? {}
      : { cancelRequestedAt: record.cancelRequestedAt }),
    ...(record.replyPreview === undefined ? {} : { replyPreview: record.replyPreview }),
    ...(record.failure === undefined
      ? interrupted
        ? { failure: `Restart interrupted ${interrupted}; outcome is unknown and was not replayed.` }
        : {}
      : { failure: record.failure }),
    ...(interrupted === undefined ? {} : { uncertain: interrupted }),
  };
}
