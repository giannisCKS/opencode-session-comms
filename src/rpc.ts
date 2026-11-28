import { Schema } from "effect";
import type { Rpc } from "@opencode/plugin";

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_CHARS = 4000;
export const MAX_TOTAL_ATTACHMENT_CHARS = 12000;
export const MAX_TEXT_CHARS = 12000;
export const MAX_SUMMARY_CHARS = 4000;
export const MAX_TASK_CHARS = 4000;
export const DEFAULT_ASK_TIMEOUT_MS = 120_000;
export const MAX_ASK_TIMEOUT_MS = 600_000;
export const MAX_RETAINED_REQUESTS = 200;
export const MAX_ACTIVITY_CHARS = 160;
export const MAX_ACTIVITIES = 200;
export const MAX_REPLY_IMAGE_BYTES = 4 * 1024 * 1024;
export const PRESENCE_LEASE_MS = 45_000;
export const MAX_PRESENCE_INSTANCES = 256;
export const MAX_PRESENCE_SESSIONS = 64;

export type AttachmentKind = "snippet" | "context";
export type Attachment = {
  readonly type: AttachmentKind;
  readonly name?: string;
  readonly text: string;
};
export type ReceiptState =
  | "admitted"
  | "acknowledged"
  | "replied"
  | "cancel-requested"
  | "failed"
  /** An interrupted write may or may not have reached the peer. It is never replayed automatically. */
  | "uncertain";
export type RequestKind = "message" | "ask" | "handover";
export type SessionState = "idle" | "busy" | "archived";

export type Receipt = {
  readonly requestId: string;
  readonly kind: RequestKind;
  readonly from: string;
  readonly to: string;
  readonly state: ReceiptState;
  readonly createdAt: number;
  readonly admissionID?: string;
  readonly acknowledgedAt?: number;
  readonly repliedAt?: number;
  readonly cancelRequestedAt?: number;
  readonly replyPreview?: string;
  readonly failure?: string;
};

export type RosterEntry = {
  readonly id: string;
  readonly title: string | null;
  readonly directory: string;
  readonly state: SessionState;
  readonly created: number;
  readonly updated: number;
  readonly busy?: number;
  readonly idle?: number;
  readonly archived?: number;
  readonly activity?: string;
  readonly activityUpdatedAt?: number;
};

export type AskReply = {
  readonly text: string;
  readonly attachments: ReadonlyArray<Attachment>;
  /** An image reply was queued natively to this session; its data is not in this result. */
  readonly imageQueued?: true;
};

export type ListInput = {
  readonly directory?: string;
  readonly archived?: boolean;
  readonly connectedOnly?: boolean;
};
export type ListOutput = { readonly sessions: ReadonlyArray<RosterEntry> };
export type StatusInput = { readonly sessionID: string; readonly target?: string };
export type StatusOutput = { readonly session: RosterEntry; readonly receipts: ReadonlyArray<Receipt> };
export type PendingInput = { readonly sessionID: string };
/** A staged image proposal. The token is redeemable only from the RPC reply path. */
export type StagedImage = {
  readonly requestId: string;
  readonly token: string;
  readonly messageID: string;
  readonly imageIndex: number;
  readonly mime: string;
  /** Sanitized excerpt of the source user text for dialog recognition. */
  readonly sourceText?: string;
  /** Sanitized attachment name or mention label for dialog recognition. */
  readonly fileName?: string;
};
export type PendingOutput = {
  readonly outgoing: ReadonlyArray<Receipt>;
  readonly incoming: ReadonlyArray<Receipt>;
  /** Omitted when empty. Never included in receipts, journal entries, or changed events. */
  readonly stagedImages?: ReadonlyArray<StagedImage>;
};
export type SendInput = {
  readonly sessionID: string;
  readonly target: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<Attachment>;
  readonly directory?: string;
};
export type SendOutput = { readonly receipt: Receipt; readonly admission: "queued" };
export type AskInput = SendInput & { readonly timeoutMs?: number };
export type AskOutput = {
  readonly requestId: string;
  readonly status: "replied" | "timeout" | "aborted";
  readonly reply: AskReply | null;
  readonly receipt: Receipt;
};
export type ReplyInput = {
  readonly sessionID: string;
  readonly replyTo: string;
  /** Empty is allowed only when `image` or `stagedImageToken` is present. */
  readonly text: string;
  readonly attachments?: ReadonlyArray<Attachment>;
  /** One explicit base64 `data:image/{png,jpeg,gif,webp};base64,...` URL, at most 4 MiB decoded. */
  readonly image?: string;
  /** Opaque token from RPC pending `stagedImages`; mutually exclusive with `image`. */
  readonly stagedImageToken?: string;
};
export type ReplyOutput = {
  readonly receipt: Receipt;
  readonly delivered: "waiting-ask" | "queued";
};
export type AcknowledgeInput = { readonly sessionID: string; readonly replyTo: string };
export type AcknowledgeOutput = { readonly receipt: Receipt; readonly duplicate: boolean };
export type CancelInput = { readonly sessionID: string; readonly replyTo: string };
export type CancelOutput = {
  readonly receipt: Receipt;
  readonly retracted: false;
  /** True when the cancellation notice was admitted to the peer queue, not when the peer processed it. */
  readonly noticeDelivered: boolean;
  readonly duplicate: boolean;
};
export type NameInput = {
  readonly sessionID: string;
  readonly alias?: string;
  readonly clear?: boolean;
};
export type NameOutput = {
  readonly sessionID: string;
  readonly alias: string | null;
  readonly title: string | null;
};
export type HandoverInput = {
  readonly sessionID: string;
  readonly target: string;
  readonly summary: string;
  readonly task?: string;
  readonly attachments?: ReadonlyArray<Attachment>;
  readonly directory?: string;
};
export type HandoverOutput = { readonly receipt: Receipt; readonly admission: "queued" };
export type PresenceInput = {
  readonly instanceID: string;
  /** Optional monotonic client revision. Older callers omit it. */
  readonly revision?: number;
  readonly sessionID?: string;
  /** Complete open-tab snapshot for this client. Omitted by legacy clients. */
  readonly sessionIDs?: ReadonlyArray<string>;
};
export type PresenceOutput = {
  readonly instanceID: string;
  readonly sessionID: string | null;
};
export type UnregisterInput = Pick<PresenceInput, "instanceID" | "revision">;

const AttachmentSchema = Schema.Struct({
  type: Schema.Literals(["snippet", "context"]),
  name: Schema.optionalKey(Schema.String),
  text: Schema.String,
});
const AttachmentListSchema = Schema.Array(AttachmentSchema);
const ReceiptSchema = Schema.Struct({
  requestId: Schema.String,
  kind: Schema.Literals(["message", "ask", "handover"]),
  from: Schema.String,
  to: Schema.String,
  state: Schema.Literals([
    "admitted",
    "acknowledged",
    "replied",
    "cancel-requested",
    "failed",
    "uncertain",
  ]),
  createdAt: Schema.Number,
  admissionID: Schema.optionalKey(Schema.String),
  acknowledgedAt: Schema.optionalKey(Schema.Number),
  repliedAt: Schema.optionalKey(Schema.Number),
  cancelRequestedAt: Schema.optionalKey(Schema.Number),
  replyPreview: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
});
const ReceiptListSchema = Schema.Array(ReceiptSchema);
const StagedImageSchema = Schema.Struct({
  requestId: Schema.String,
  token: Schema.String,
  messageID: Schema.String,
  imageIndex: Schema.Number,
  mime: Schema.String,
  sourceText: Schema.optionalKey(Schema.String),
  fileName: Schema.optionalKey(Schema.String),
});
const RosterSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.NullOr(Schema.String),
  directory: Schema.String,
  state: Schema.Literals(["idle", "busy", "archived"]),
  created: Schema.Number,
  updated: Schema.Number,
  busy: Schema.optionalKey(Schema.Number),
  idle: Schema.optionalKey(Schema.Number),
  archived: Schema.optionalKey(Schema.Number),
  activity: Schema.optionalKey(Schema.String),
  activityUpdatedAt: Schema.optionalKey(Schema.Number),
});
const AskReplySchema = Schema.Struct({
  text: Schema.String,
  attachments: AttachmentListSchema,
  imageQueued: Schema.optionalKey(Schema.Literal(true)),
});
const SessionInput = Schema.Struct({ sessionID: Schema.String });
const SendInputSchema = Schema.Struct({
  sessionID: Schema.String,
  target: Schema.String,
  text: Schema.String,
  attachments: Schema.optionalKey(AttachmentListSchema),
  directory: Schema.optionalKey(Schema.String),
});
const PresenceInputSchema = Schema.Struct({
  instanceID: Schema.String,
  revision: Schema.optionalKey(Schema.Number),
  sessionID: Schema.optionalKey(Schema.String),
  sessionIDs: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_PRESENCE_SESSIONS)),
  ),
});
const PresenceOutputSchema = Schema.Struct({
  instanceID: Schema.String,
  sessionID: Schema.NullOr(Schema.String),
});
const InstanceInputSchema = Schema.Struct({
  instanceID: Schema.String,
  revision: Schema.optionalKey(Schema.Number),
});

/**
 * Portable RPC contract shared by the server plugin and terminal picker.
 * The caller session ID is an input claim. The server checks that the session exists
 * and enforces each cross-session permission. The RPC context exposes no caller identity.
 */
export const sessionCommsRpc = {
  id: "opencode.session-comms",
  methods: {
    list: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        directory: Schema.optionalKey(Schema.String),
        archived: Schema.optionalKey(Schema.Boolean),
        connectedOnly: Schema.optionalKey(Schema.Boolean),
      }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({ sessions: Schema.Array(RosterSchema) })),
    },
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, target: Schema.optionalKey(Schema.String) }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({ session: RosterSchema, receipts: ReceiptListSchema }),),
    },
    pending: {
      input: Schema.toStandardSchemaV1(SessionInput),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        outgoing: ReceiptListSchema,
        incoming: ReceiptListSchema,
        stagedImages: Schema.optionalKey(Schema.Array(StagedImageSchema)),
      }),),
    },
    send: {
      input: Schema.toStandardSchemaV1(SendInputSchema),
      output: Schema.toStandardSchemaV1(Schema.Struct({ receipt: ReceiptSchema, admission: Schema.Literal("queued") }),),
    },
    ask: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        sessionID: Schema.String,
        target: Schema.String,
        text: Schema.String,
        attachments: Schema.optionalKey(AttachmentListSchema),
        directory: Schema.optionalKey(Schema.String),
        timeoutMs: Schema.optionalKey(Schema.Number),
      }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        requestId: Schema.String,
        status: Schema.Literals(["replied", "timeout", "aborted"]),
        reply: Schema.NullOr(AskReplySchema),
        receipt: ReceiptSchema,
      }),),
    },
    reply: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        sessionID: Schema.String,
        replyTo: Schema.String,
        text: Schema.String,
        attachments: Schema.optionalKey(AttachmentListSchema),
        image: Schema.optionalKey(Schema.String),
        stagedImageToken: Schema.optionalKey(Schema.String),
      }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        receipt: ReceiptSchema,
        delivered: Schema.Literals(["waiting-ask", "queued"]),
      }),),
    },
    acknowledge: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, replyTo: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ receipt: ReceiptSchema, duplicate: Schema.Boolean })),
    },
    cancel: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, replyTo: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        receipt: ReceiptSchema,
        retracted: Schema.Literal(false),
        noticeDelivered: Schema.Boolean,
        duplicate: Schema.Boolean,
      }),),
    },
    name: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        sessionID: Schema.String,
        alias: Schema.optionalKey(Schema.String),
        clear: Schema.optionalKey(Schema.Boolean),
      }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({
        sessionID: Schema.String,
        alias: Schema.NullOr(Schema.String),
        title: Schema.NullOr(Schema.String),
      }),),
    },
    handover: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        sessionID: Schema.String,
        target: Schema.String,
        summary: Schema.String,
        task: Schema.optionalKey(Schema.String),
        attachments: Schema.optionalKey(AttachmentListSchema),
        directory: Schema.optionalKey(Schema.String),
      }),),
      output: Schema.toStandardSchemaV1(Schema.Struct({ receipt: ReceiptSchema, admission: Schema.Literal("queued") }),),
    },
    register: {
      input: Schema.toStandardSchemaV1(PresenceInputSchema),
      output: Schema.toStandardSchemaV1(PresenceOutputSchema),
    },
    heartbeat: {
      input: Schema.toStandardSchemaV1(PresenceInputSchema),
      output: Schema.toStandardSchemaV1(PresenceOutputSchema),
    },
    unregister: {
      input: Schema.toStandardSchemaV1(InstanceInputSchema),
      output: Schema.toStandardSchemaV1(PresenceOutputSchema),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({ receipt: ReceiptSchema })),
    },
  },
} as const satisfies Rpc.PortableDefinition;
