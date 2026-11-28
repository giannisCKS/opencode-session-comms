export const TOOL_NAME = "session_comms";
// Server slash commands currently do nothing in the host, so registration is off.
// Tool and RPC stay active. Set to true when the host dispatches /session-comms-* commands.
export const REGISTER_COMMANDS = false;
export const LEGACY_ALIAS_KEY = "session_comms.aliases.v1";
export const ALIAS_KEY_PREFIX = "session_comms.alias.v2.";
export const JOURNAL_KEY_PREFIX = "session_comms.request.v1.";
export const JOURNAL_VERSION = 1;
// Consumed direct-image authorizations are durable and independent of receipt retention.
export const DIRECT_AUTH_KEY_PREFIX = "session_comms.direct-auth.v1.";
export const DIRECT_AUTH_VERSION = 1;
// Verified provenance for images received through Session Comms. No bytes or paths.
// Live retention is bounded by count and age; a failed live prune blocks the admission.
export const RECEIVED_IMAGE_KEY_PREFIX = "session_comms.received-image.v1.";
export const RECEIVED_IMAGE_VERSION = 1;
export const MAX_RECEIVED_IMAGES = 200;
export const RECEIVED_IMAGE_TTL_MS = 24 * 60 * 60_000;
export const PAGE_LIMIT = 100;
export const MAX_PAGES = 100;
export const PREVIEW_CHARS = 240;
export const PRESENCE_KEY_PREFIX = "session_comms.presence.v2.";
export const PRESENCE_VERSION = 2;
export const ACTIVITY_KEY_PREFIX = "session_comms.activity.v1.";
export const ACTIVITY_VERSION = 1;

export const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const FULL_SESSION_ID = /^ses_[0-9A-Za-z]{26}$/;
export const REQUEST_ID = /^req_[0-9a-f]{32}$/;
export const MESSAGE_ID = /^msg_[0-9A-Za-z]{1,64}$/;
export const SESSION_REF = /^ses_[^\s]{1,196}$/;
export const INSTANCE_ID = /^[!-~]{1,64}$/;
export const ACTIVITY_SESSION_ID = /^ses_[0-9A-Za-z_-]{1,196}$/;

export const RECEIPT_STATES = [
  "admitted",
  "acknowledged",
  "replied",
  "cancel-requested",
  "failed",
  "uncertain",
] as const;
export const PENDING_ACTIONS = ["admission", "reply", "acknowledge", "cancel"] as const;
export type PendingAction = (typeof PENDING_ACTIONS)[number];

export const ACTIONS = [
  "list",
  "list-cwd",
  "activity",
  "status",
  "pending",
  "send",
  "ask",
  "reply",
  "acknowledge",
  "cancel",
  "handover",
] as const;
export type Action = (typeof ACTIONS)[number];
