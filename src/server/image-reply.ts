import { createHash } from "node:crypto";
import {
  MESSAGE_ID,
  RECEIVED_IMAGE_KEY_PREFIX,
  RECEIVED_IMAGE_VERSION,
  REQUEST_ID,
  SESSION_REF,
} from "./constants.js";
import { SessionCommsError, messageOf, parseReplyImage } from "./util.js";

type ContextFile = {
  readonly mime?: unknown;
  readonly data?: unknown;
  readonly name?: unknown;
  readonly uri?: unknown;
  readonly mention?: { readonly text?: unknown } | undefined;
  readonly source?: { readonly type?: unknown; readonly uri?: unknown } | undefined;
};

type ContextMessage = {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly type?: unknown;
  readonly metadata?: unknown;
  readonly text?: unknown;
  readonly files?: ReadonlyArray<ContextFile> | undefined;
};

export type SelectedImage = {
  readonly messageID: string;
  readonly imageIndex: number;
  readonly mime: string;
  readonly dataUrl: string;
  readonly digest: string;
  readonly sourceText?: string;
  readonly fileName?: string;
};

const MAX_SOURCE_TEXT = 160;
const MAX_FILE_NAME = 120;

// Keep in step with the TUI display sanitizer: C0/C1 controls and bidi overrides.
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// Format characters that render as nothing; strip them so visible names compare as displayed.
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/** Metadata the plugin writes when it injects a peer ask as a user message. */
export function isPluginInjected(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>).source === "opencode-session-comms";
}

function injectedPeer(message: ContextMessage): boolean {
  return isPluginInjected(message.metadata);
}

type AskIdentity = { readonly id: string; readonly from: string };

type AskMessageLike = {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly type?: unknown;
  readonly metadata?: unknown;
};

/** Matches only metadata this plugin wrote when admitting the exact ask. */
export function askMetadataMatches(metadata: unknown, request: AskIdentity): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const record = metadata as Record<string, unknown>;
  return (
    record.source === "opencode-session-comms" &&
    record.kind === "ask" &&
    record.requestID === request.id &&
    record.senderSessionID === request.from
  );
}

/** Requires the exact pre-bound inbox message ID, not just matching metadata. */
export function matchesAskMessage(
  message: AskMessageLike,
  request: AskIdentity & { readonly messageID?: string },
): boolean {
  const isUser = message.role === "user" || message.type === "user";
  return (
    isUser &&
    request.messageID !== undefined &&
    message.id === request.messageID &&
    askMetadataMatches(message.metadata, request)
  );
}

function collapse(value: string): string {
  return value
    .replace(UNSAFE_DISPLAY, " ")
    .replace(DEFAULT_IGNORABLE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** One-line display label with control and bidi characters removed. */
export function sanitizeDisplayText(value: string): string {
  return collapse(value);
}

function excerpt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = collapse(value);
  if (!cleaned) return undefined;
  return cleaned.length > MAX_SOURCE_TEXT
    ? `${cleaned.slice(0, MAX_SOURCE_TEXT - 1)}…`
    : cleaned;
}

function labelOf(file: ContextFile): string | undefined {
  const candidates = [file.name, file.mention?.text];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const collapsed = collapse(candidate);
    if (!collapsed) continue;
    return collapsed.length > MAX_FILE_NAME
      ? `${collapsed.slice(0, MAX_FILE_NAME - 1)}…`
      : collapsed;
  }
  return undefined;
}

/** Compare what the dialog actually displays: Unicode NFC, then casefold. */
function normalizedLabel(label: string): string {
  return label.normalize("NFC").toLocaleLowerCase();
}

function isImage(file: ContextFile): boolean {
  return typeof file.mime === "string" && file.mime.startsWith("image/");
}

type ImageBytes = { readonly mime: string; readonly data: string };

/** Bytes embedded in a data URI. Parsing never resolves or opens the URI. */
function dataURIBytes(uri: string): ImageBytes | undefined {
  try {
    parseReplyImage(uri);
  } catch {
    return undefined;
  }
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(uri);
  return match ? { mime: match[1]!, data: match[2]! } : undefined;
}

/** A materialized local file must carry its bytes and a file: URI; the path is never opened. */
function isFileURI(uri: string): boolean {
  try {
    return new URL(uri).protocol === "file:";
  } catch {
    return false;
  }
}

/**
 * Bytes for one context file. Inline data and embedded data URIs are always
 * accepted. A host-materialized file: URI is accepted only when the caller
 * allows it; only the bytes already present in the message are used.
 */
function fileBytes(file: ContextFile, allowFileURI: boolean): ImageBytes | undefined {
  const source = file.source;
  if (source?.type === "inline") {
    return typeof file.mime === "string" && typeof file.data === "string"
      ? { mime: file.mime, data: file.data }
      : undefined;
  }
  if (source?.type !== "uri") return undefined;
  const uri = typeof source.uri === "string" ? source.uri : file.uri;
  if (typeof uri !== "string") return undefined;
  if (uri.startsWith("data:")) return dataURIBytes(uri);
  if (!allowFileURI || !isFileURI(uri)) return undefined;
  return typeof file.mime === "string" && typeof file.data === "string"
    ? { mime: file.mime, data: file.data }
    : undefined;
}

/**
 * One image from a user message. With more than one image, the selected image
 * needs its own visible label that no sibling image shares, so the user can
 * recognize exactly which one is staged.
 */
function imageOf(
  message: ContextMessage,
  imageIndex: number,
  allowFileURI = false,
): SelectedImage {
  if (typeof message.id !== "string" || !message.id) {
    throw new SessionCommsError("The current user message has no stable ID.");
  }
  const files = Array.isArray(message.files) ? message.files : [];
  if (imageIndex > files.length) {
    throw new SessionCommsError(
      `The current user message has no attachment at 1-based imageIndex ${imageIndex}.`,
    );
  }
  const file = files[imageIndex - 1]!;
  const bytes = fileBytes(file, allowFileURI);
  if (!bytes) {
    throw new SessionCommsError(
      allowFileURI
        ? `Attachment ${imageIndex} of the current user message is not an inline image or a materialized local file image.`
        : `Attachment ${imageIndex} of the current user message is not inline image data.`,
    );
  }
  const fileName = labelOf(file);
  const imageFiles = files.filter(isImage);
  if (imageFiles.length > 1) {
    if (!fileName) {
      throw new SessionCommsError(
        `Attachment ${imageIndex} needs a visible name because the current user message has ${imageFiles.length} images.`,
      );
    }
    const key = normalizedLabel(fileName);
    const duplicate = imageFiles.some((other) => {
      if (other === file) return false;
      const otherLabel = labelOf(other);
      return otherLabel !== undefined && normalizedLabel(otherLabel) === key;
    });
    if (duplicate) {
      throw new SessionCommsError(
        `Attachment ${imageIndex} has a name shared with another image; the image was not staged. Add distinct names first.`,
      );
    }
  }
  const dataUrl = `data:${bytes.mime};base64,${bytes.data}`;
  try {
    parseReplyImage(dataUrl);
  } catch (error) {
    throw new SessionCommsError(
      `Attachment ${imageIndex} of the current user message is not a supported image: ${messageOf(error)}`,
    );
  }
  const sourceText = excerpt(message.text);
  return {
    messageID: message.id,
    imageIndex,
    mime: bytes.mime,
    dataUrl,
    digest: createHash("sha256").update(dataUrl).digest("hex"),
    ...(sourceText === undefined ? {} : { sourceText }),
    ...(fileName === undefined ? {} : { fileName }),
  };
}

/**
 * Resolves one image from the user message that immediately precedes the exact
 * assistant message containing the calling tool. Any newer user message or a
 * peer-injected message disqualifies the source.
 */
export function selectStagedImage(
  messages: readonly unknown[],
  anchorMessageID: string,
  imageIndex: number,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const anchor = list.findIndex(
    (message) => message.type === "assistant" && message.id === anchorMessageID,
  );
  if (anchor < 0) {
    throw new SessionCommsError(
      "The calling tool message is not available in the session context; the image was not staged.",
    );
  }
  if (list.slice(anchor + 1).some((message) => message.type === "user")) {
    throw new SessionCommsError("A newer user message exists; the image was not staged.");
  }
  let user: ContextMessage | undefined;
  for (let index = anchor - 1; index >= 0; index -= 1) {
    if (list[index]!.type === "user") {
      user = list[index];
      break;
    }
  }
  if (!user) {
    throw new SessionCommsError(
      "The current user message could not be resolved from the session context; the image was not staged.",
    );
  }
  if (injectedPeer(user)) {
    throw new SessionCommsError(
      "The current user message is Session Comms peer data, not a user attachment.",
    );
  }
  return imageOf(user, imageIndex);
}

/** Re-resolves the approved source and requires it to still be the latest user message. */
export function selectLatestUserImage(
  messages: readonly unknown[],
  messageID: string,
  imageIndex: number,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const latest = [...list].reverse().find((message) => message.type === "user");
  if (!latest || latest.id !== messageID) {
    throw new SessionCommsError(
      "The approved image source is no longer the current user message; the staged image was not sent.",
    );
  }
  if (injectedPeer(latest)) {
    throw new SessionCommsError(
      "The approved image source is Session Comms peer data; the staged image was not sent.",
    );
  }
  return imageOf(latest, imageIndex);
}

type SharingDirective =
  | { readonly kind: "send"; readonly imageIndex: number; readonly recipient: string }
  | { readonly kind: "share"; readonly imageIndex: number };

export type PeerMessageVerifier = (message: {
  readonly id?: unknown;
  readonly metadata?: unknown;
}) => boolean;

// Absolute end: JavaScript `$` also matches before a trailing line terminator.
const SEND_DIRECTIVE = /^Send image ([1-9][0-9]{0,5}) to (ses_[0-9A-Za-z]{26})(?![\s\S])/;
const SHARE_DIRECTIVE = /^Share image ([1-9][0-9]{0,5}) on request(?![\s\S])/;

/** Only an exact first line authorizes sharing; later lines are ordinary instructions. */
export function firstLineDirective(text: unknown): SharingDirective | undefined {
  if (typeof text !== "string") return undefined;
  const newline = text.indexOf("\n");
  const raw = newline < 0 ? text : text.slice(0, newline);
  // Normalize only a real CRLF delimiter; bare CR and surrounding whitespace are not consent.
  const line = newline > 0 && text[newline - 1] === "\r" ? raw.slice(0, -1) : raw;
  if (line.includes("\r")) return undefined;
  const send = SEND_DIRECTIVE.exec(line);
  if (send) return { kind: "send", imageIndex: Number(send[1]), recipient: send[2]! };
  const share = SHARE_DIRECTIVE.exec(line);
  if (share) return { kind: "share", imageIndex: Number(share[1]) };
  return undefined;
}

/** Direct sends never fall back past the latest actual user message. */
function latestUserBefore(list: readonly ContextMessage[], anchor: number): ContextMessage {
  for (let index = anchor - 1; index >= 0; index -= 1) {
    const message = list[index]!;
    if (message.type === "user") return message;
  }
  throw new SessionCommsError(
    "The current user message could not be resolved from the session context; the image was not sent.",
  );
}

function latestUserAtEnd(list: readonly ContextMessage[]): ContextMessage {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]!;
    if (message.type === "user") return message;
  }
  throw new SessionCommsError(
    "The current user message could not be resolved from the session context; the image was not sent.",
  );
}

/** Verified peer admissions are skipped; any other plugin-labeled message is a boundary. */
function latestShareUserBefore(
  list: readonly ContextMessage[],
  anchor: number,
  verifiedPeer: PeerMessageVerifier,
): ContextMessage | undefined {
  for (let index = anchor - 1; index >= 0; index -= 1) {
    const message = list[index]!;
    if (message.type !== "user") continue;
    if (!injectedPeer(message)) return message;
    if (verifiedPeer(message)) continue;
    return undefined;
  }
  return undefined;
}

function latestShareUserAtEnd(
  list: readonly ContextMessage[],
  verifiedPeer: PeerMessageVerifier,
): ContextMessage | undefined {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]!;
    if (message.type !== "user") continue;
    if (!injectedPeer(message)) return message;
    if (verifiedPeer(message)) continue;
    return undefined;
  }
  return undefined;
}

function requireUserPrompt(user: ContextMessage, when: "current" | "latest"): ContextMessage {  if (injectedPeer(user)) {
    throw new SessionCommsError(
      when === "current"
        ? "The current user message is Session Comms peer data, not an authorized user prompt; the image was not sent."
        : "The latest user message is Session Comms peer data; the image was not sent.",
    );
  }
  return user;
}

function anchorIndex(list: readonly ContextMessage[], anchorMessageID: string): number {
  const anchor = list.findIndex(
    (message) => message.type === "assistant" && message.id === anchorMessageID,
  );
  if (anchor < 0) {
    throw new SessionCommsError(
      "The calling tool message is not available in the session context; the image was not sent.",
    );
  }
  const newer = list
    .slice(anchor + 1)
    .some((message) => message.type === "user" && !injectedPeer(message));
  if (newer) {
    throw new SessionCommsError("A newer user message exists; the image was not sent.");
  }
  return anchor;
}

function directiveImage(
  user: ContextMessage,
  directive: SharingDirective | undefined,
  imageIndex: number,
  recipient?: string,
): SelectedImage {
  if (!directive) {
    throw new SessionCommsError(
      "The current user prompt has no exact first-line image sharing directive; the image was not sent.",
    );
  }
  if (directive.imageIndex !== imageIndex) {
    throw new SessionCommsError(
      `imageIndex ${imageIndex} does not match the authorized image ${directive.imageIndex}; the image was not sent.`,
    );
  }
  if (directive.kind === "send" && directive.recipient !== recipient) {
    throw new SessionCommsError(
      clientMismatch(directive.recipient, recipient),
    );
  }
  if (directive.kind === "share") {
    throw new SessionCommsError(
      "The current user prompt authorizes a peer image reply, not a direct send; the image was not sent.",
    );
  }
  return imageOf(user, imageIndex, true);
}

function clientMismatch(authorized: string, requested: string | undefined): string {
  return `The authorized recipient ${quoteValue(authorized)} does not match ${quoteValue(requested)}; the image was not sent.`;
}

function quoteValue(value: string | undefined): string {
  return JSON.stringify(value ?? "");
}

/** Direct send: the latest actual user prompt must name this exact image and full session ID. */
export function selectSendImage(
  messages: readonly unknown[],
  anchorMessageID: string,
  imageIndex: number,
  recipient: string,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const anchor = anchorIndex(list, anchorMessageID);
  const user = requireUserPrompt(latestUserBefore(list, anchor), "current");
  const directive = firstLineDirective(user.text);
  if (directive?.kind === "share") {
    throw new SessionCommsError(
      "The current user prompt authorizes a peer image reply, not a direct send; the image was not sent.",
    );
  }
  return directiveImage(user, directive, imageIndex, recipient);
}

/**
 * Structured peer reply: returns undefined unless the latest non-peer prompt
 * marks this exact image as shareable. The caller keeps its manual fallback.
 */
export function selectSharedImageIfMarked(
  messages: readonly unknown[],
  anchorMessageID: string,
  imageIndex: number,
  verifiedPeer: PeerMessageVerifier,
): SelectedImage | undefined {
  const list = messages as readonly ContextMessage[];
  const anchor = anchorIndex(list, anchorMessageID);
  const user = latestShareUserBefore(list, anchor, verifiedPeer);
  if (!user) return undefined;
  const directive = firstLineDirective(user.text);
  if (!directive || directive.kind !== "share" || directive.imageIndex !== imageIndex) {
    return undefined;
  }
  return imageOf(user, imageIndex, true);
}

/** Revalidates a direct send source after the durable intent write. */
export function selectLatestSendImage(
  messages: readonly unknown[],
  messageID: string,
  imageIndex: number,
  recipient: string,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const latest = requireUserPrompt(latestUserAtEnd(list), "latest");
  if (latest.id !== messageID) {
    throw new SessionCommsError(
      "The authorized image source is no longer the current user prompt; the image was not sent.",
    );
  }
  const directive = firstLineDirective(latest.text);
  if (directive?.kind === "share") {
    throw new SessionCommsError(
      "The current user prompt authorizes a peer image reply, not a direct send; the image was not sent.",
    );
  }
  return directiveImage(latest, directive, imageIndex, recipient);
}

/** Revalidates a structured peer reply source after the durable intent write. */
export function selectLatestSharedImage(
  messages: readonly unknown[],
  messageID: string,
  imageIndex: number,
  verifiedPeer: PeerMessageVerifier,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const latest = latestShareUserAtEnd(list, verifiedPeer);
  if (!latest) {
    throw new SessionCommsError(
      "The latest user message is not a verified Session Comms admission; the image was not sent.",
    );
  }
  if (latest.id !== messageID) {
    throw new SessionCommsError(
      "The authorized image source is no longer the current user prompt; the image was not sent.",
    );
  }
  const directive = firstLineDirective(latest.text);
  if (!directive || directive.kind !== "share" || directive.imageIndex !== imageIndex) {
    throw new SessionCommsError(
      "The current user prompt no longer authorizes this image for a peer reply; the image was not sent.",
    );
  }
  return imageOf(latest, imageIndex, true);
}

/** Durable proof for one image admitted through Session Comms. Bytes and paths are never stored. */
export type ReceivedImageRecord = {
  readonly version: typeof RECEIVED_IMAGE_VERSION;
  readonly messageID: string;
  readonly recipientID: string;
  readonly kind: "message" | "reply";
  readonly requestID: string;
  readonly senderID: string;
  readonly mime: string;
  readonly digest: string;
  readonly createdAt: number;
};

export function receivedImageKey(messageID: string): string {
  return `${RECEIVED_IMAGE_KEY_PREFIX}${messageID}`;
}

const RECEIVED_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp)$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** Rejects malformed or foreign records instead of trusting a handle on its own. */
export function parseReceivedImage(key: string, value: unknown): ReceivedImageRecord | undefined {
  if (!key.startsWith(RECEIVED_IMAGE_KEY_PREFIX)) return undefined;
  const messageID = key.slice(RECEIVED_IMAGE_KEY_PREFIX.length);
  if (!MESSAGE_ID.test(messageID)) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== RECEIVED_IMAGE_VERSION || record.messageID !== messageID) return undefined;
  if (record.kind !== "message" && record.kind !== "reply") return undefined;
  if (typeof record.recipientID !== "string" || !SESSION_REF.test(record.recipientID)) return undefined;
  if (typeof record.senderID !== "string" || !SESSION_REF.test(record.senderID)) return undefined;
  if (typeof record.requestID !== "string" || !REQUEST_ID.test(record.requestID)) return undefined;
  if (typeof record.mime !== "string" || !RECEIVED_IMAGE_MIME.test(record.mime)) return undefined;
  if (typeof record.digest !== "string" || !DIGEST.test(record.digest)) return undefined;
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt) || record.createdAt < 0) {
    return undefined;
  }
  return {
    version: RECEIVED_IMAGE_VERSION,
    messageID,
    recipientID: record.recipientID,
    kind: record.kind,
    requestID: record.requestID,
    senderID: record.senderID,
    mime: record.mime,
    digest: record.digest,
    createdAt: record.createdAt,
  };
}

/** Matches only metadata this plugin wrote when admitting the exact image message. */
export function receivedMetadataMatches(
  metadata: unknown,
  expected: Pick<ReceivedImageRecord, "kind" | "requestID" | "senderID">,
): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const record = metadata as Record<string, unknown>;
  return (
    record.source === "opencode-session-comms" &&
    record.kind === expected.kind &&
    record.requestID === expected.requestID &&
    record.senderSessionID === expected.senderID
  );
}

/**
 * Resolves the exact native message named by a verified handle. The message must
 * already be in this session's context before the calling tool message, carry
 * the plugin-authored metadata recorded at admission, and hold one image whose
 * bytes match the recorded digest. No other message or attachment is searched.
 */
export function selectReceivedImage(
  messages: readonly unknown[],
  anchorMessageID: string,
  receivedMessageID: string,
  expected: ReceivedImageRecord,
): SelectedImage {
  const list = messages as readonly ContextMessage[];
  const anchor = list.findIndex(
    (message) => message.type === "assistant" && message.id === anchorMessageID,
  );
  if (anchor < 0) {
    throw new SessionCommsError(
      "The calling tool message is not available in the session context; the received image was not sent.",
    );
  }
  const index = list.findIndex((message) => message.id === receivedMessageID);
  if (index < 0) {
    throw new SessionCommsError(
      "The received image is not present in this session context; the image was not sent.",
    );
  }
  if (index > anchor) {
    throw new SessionCommsError(
      "The received image is newer than the calling tool message; the image was not sent.",
    );
  }
  const message = list[index]!;
  if (message.type !== "user" && message.role !== "user") {
    throw new SessionCommsError("The received image reference is not a user message; the image was not sent.");
  }
  if (!receivedMetadataMatches(message.metadata, expected)) {
    throw new SessionCommsError(
      "The received image provenance does not match its admitted record; the image was not sent.",
    );
  }
  const files = Array.isArray(message.files) ? message.files : [];
  const matches: Array<{ readonly index: number; readonly bytes: ImageBytes }> = [];
  for (const [fileIndex, file] of files.entries()) {
    const bytes = fileBytes(file, false);
    if (!bytes || bytes.mime !== expected.mime) continue;
    const dataUrl = `data:${bytes.mime};base64,${bytes.data}`;
    if (createHash("sha256").update(dataUrl).digest("hex") !== expected.digest) continue;
    matches.push({ index: fileIndex, bytes });
  }
  if (matches.length !== 1) {
    throw new SessionCommsError(
      "The received image bytes no longer match the admitted source; the image was not sent.",
    );
  }
  const match = matches[0]!;
  const dataUrl = `data:${match.bytes.mime};base64,${match.bytes.data}`;
  try {
    parseReplyImage(dataUrl);
  } catch (error) {
    throw new SessionCommsError(
      `The received image is not a supported image: ${messageOf(error)}`,
    );
  }
  return {
    messageID: receivedMessageID,
    imageIndex: match.index + 1,
    mime: match.bytes.mime,
    dataUrl,
    digest: expected.digest,
  };
}
