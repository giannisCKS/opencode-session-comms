import type { Plugin } from "@opencode/plugin";
import type { Attachment, Receipt, RequestKind } from "../rpc.js";
import type { PendingAction } from "./constants.js";

export type Context = Plugin.Context;

export type SessionSummary = {
  readonly id: string;
  readonly title?: string;
  readonly parentID?: string;
  readonly agent?: string;
  readonly time: {
    readonly created: number;
    readonly updated: number;
    readonly busy?: number;
    readonly idle?: number;
    readonly archived?: number;
  };
  readonly location: { readonly directory: string; readonly workspaceID?: string };
};

export type Aliases = Record<string, string>;

export type AliasRecord = { alias: string; previousTitle: string };

export type SessionFilter = {
  directory?: string;
  archived?: boolean;
};

export type ResolveOptions = {
  directory?: string;
  allowArchived?: boolean;
  aliases?: Aliases;
};

export type Origin = {
  agent?: string;
  source?: { type: "tool"; messageID: string; id: string };
  via?: "tool" | "command" | "rpc";
};

export type RequestRecord = {
  id: string;
  kind: RequestKind;
  from: string;
  to: string;
  text: string;
  attachments: Attachment[];
  createdAt: number;
  state: Receipt["state"];
  owner?: symbol;
  /** Pre-bound initial inbox message ID; not part of the public receipt. */
  messageID?: string;
  inFlight?: boolean;
  admissionID?: string;
  acknowledgedAt?: number;
  repliedAt?: number;
  cancelRequestedAt?: number;
  replyPreview?: string;
  failure?: string;
  replyInFlight?: boolean;
  /** A native image reply is queued or awaiting its admission result. */
  imageReplyInFlight?: boolean;
  ackInFlight?: boolean;
  cancelInFlight?: boolean;
  /** Persisted intent for an interrupted action. Never restored as an in-flight flag. */
  pending?: PendingAction | undefined;
  /** Which action was interrupted before its outcome was known. */
  uncertain?: PendingAction | undefined;
  /** In-memory only: the requester asked for an image reply, not authorization. */
  requestImage?: boolean;
  /** In-memory only proposal shared through the coordination state. Never journaled. */
  stagedImage?: StagedImageProposal | undefined;
};

/** Durable subset of a request. Peer content is persisted only as a bounded replyPreview. */
export type JournalRecord = {
  version: 1;
  id: string;
  kind: RequestKind;
  from: string;
  to: string;
  createdAt: number;
  state: Receipt["state"];
  messageID?: string;
  pending?: PendingAction;
  uncertain?: PendingAction;
  admissionID?: string;
  acknowledgedAt?: number;
  repliedAt?: number;
  cancelRequestedAt?: number;
  replyPreview?: string;
  failure?: string;
};

export type AskResult =
  | { status: "replied"; request: RequestRecord; envelope: PeerEnvelope; imageQueued?: true }
  | { status: "timeout"; request: RequestRecord; timeoutMs: number }
  | { status: "aborted"; request: RequestRecord };

export type Waiter = {
  requestID: string;
  settled: boolean;
  timer: NodeJS.Timeout | undefined;
  resolve: (result: AskResult) => void;
  owner?: symbol;
  signal?: AbortSignal;
  onAbort?: () => void;
};

/** Immutable identity and digest for one staged image proposal. Bytes are never retained. */
export type StagedImageProposal = {
  readonly requestId: string;
  readonly token: string;
  readonly messageID: string;
  readonly imageIndex: number;
  readonly mime: string;
  readonly sessionID: string;
  readonly digest: string;
  readonly expiresAt: number;
  /** Sanitized excerpt of the source user text; never bytes or the token. */
  readonly sourceText?: string;
  /** Sanitized recognizable attachment name or mention label. */
  readonly fileName?: string;
  /** Service that staged this proposal; cleared with that service's owned state. */
  readonly owner?: symbol;
};

export type EnvelopeKind =
  | "message"
  | "ask"
  | "reply"
  | "handover"
  | "receipt"
  | "cancel-request";

export type PeerEnvelope = {
  readonly type: "session_comms";
  readonly version: 1;
  readonly kind: EnvelopeKind;
  readonly id: string;
  readonly replyTo?: string;
  readonly sender: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
  };
  readonly body?: string;
  /** Exact native message ID when this envelope carries a Session Comms image. */
  readonly inboxMessageID?: string;
  readonly attachments?: ReadonlyArray<Attachment>;
  readonly summary?: string;
  readonly task?: string;
  readonly note?: string;
};

export type PresenceLease = {
  /** Legacy single-session route. Used only when `sessionIDs` is absent. */
  sessionID: string | null;
  /** Authoritative open-tab snapshot when present; an empty list means none. */
  sessionIDs?: string[];
  expiresAt: number;
};

export type Activity = {
  readonly sessionID: string;
  readonly text: string;
  readonly updatedAt: number;
};
