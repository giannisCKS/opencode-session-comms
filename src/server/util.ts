import { randomUUID } from "node:crypto";
import {
  DEFAULT_ASK_TIMEOUT_MS,
  MAX_ASK_TIMEOUT_MS,
  MAX_ATTACHMENT_CHARS,
  MAX_ATTACHMENTS,
  MAX_REPLY_IMAGE_BYTES,
  MAX_TEXT_CHARS,
  MAX_TOTAL_ATTACHMENT_CHARS,
  type Attachment,
} from "../rpc.js";
import { PREVIEW_CHARS } from "./constants.js";

export class SessionCommsError extends Error {
  override name = "SessionCommsError";
}

export function newID(prefix: "req" | "msg"): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function boundedText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new SessionCommsError(`${field} is required.`);
  if (value.length > max) throw new SessionCommsError(`${field} must not exceed ${max} characters.`);
  return value;
}

export function preview(value: string): string {
  return value.length > PREVIEW_CHARS ? `${value.slice(0, PREVIEW_CHARS)}…` : value;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function quote(value: string): string {
  return JSON.stringify(value);
}

export function requiredText(value: unknown): string {
  return boundedText(value, "Message text", MAX_TEXT_CHARS);
}

/** A reply may carry an image without text; text-only replies keep the required message. */
export function replyText(value: unknown, hasImage: boolean): string {
  if (!hasImage) return requiredText(value);
  if (typeof value !== "string") throw new SessionCommsError("Message text is required.");
  if (value.length > MAX_TEXT_CHARS) {
    throw new SessionCommsError(`Message text must not exceed ${MAX_TEXT_CHARS} characters.`);
  }
  return value.trim() ? value : "";
}

const REPLY_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((value, index) => bytes[index] === value);
}

/** Magic-byte type check without a codec dependency. */
function matchesImageType(mime: string, bytes: Uint8Array): boolean {
  switch (mime) {
    case "png":
      return hasPrefix(bytes, PNG_SIGNATURE);
    case "jpeg":
      return hasPrefix(bytes, [0xff, 0xd8, 0xff]);
    case "gif":
      return (
        hasPrefix(bytes, [0x47, 0x49, 0x46, 0x38]) &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      );
    case "webp":
      return (
        hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) &&
        hasPrefix(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50])
      );
    default:
      return false;
  }
}

/** PNG chunk framing: IHDR first, at least one IDAT, IEND last, no overrun. */
function hasPngStructure(bytes: Buffer): boolean {
  if (bytes.length < 8 + 25 + 12) return false;
  let offset = 8;
  let sawHeader = false;
  let sawData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) return false;
      sawHeader = true;
    } else if (type === "IEND") {
      return length === 0 && sawData && end === bytes.length;
    } else if (type === "IDAT") {
      sawData = true;
    }
    offset = end;
  }
  return false;
}

/** JPEG framing: SOI, EOI, and a bounded first segment with a non-empty payload. */
function hasJpegStructure(bytes: Buffer): boolean {
  if (bytes.length < 8) return false;
  if (bytes[2] !== 0xff) return false;
  const marker = bytes[3];
  if (marker === undefined) return false;
  if (marker === 0x00 || marker === 0xff) return false;
  if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) return false;
  const segmentLength = bytes.readUInt16BE(4);
  if (segmentLength <= 2) return false;
  if (4 + segmentLength > bytes.length - 2) return false;
  return (
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

/** GIF framing: logical screen descriptor present and trailer last. */
function hasGifStructure(bytes: Buffer): boolean {
  return bytes.length >= 14 && bytes[bytes.length - 1] === 0x3b;
}

/** RIFF WebP: declared size matches, first chunk is a known WebP chunk within bounds. */
function hasWebpStructure(bytes: Buffer): boolean {
  if (bytes.length < 20) return false;
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  const chunkSize = bytes.readUInt32LE(16);
  const chunkEnd = 20 + chunkSize;
  if (chunkEnd > bytes.length) return false;
  if (chunkSize % 2 === 1 && chunkEnd + 1 > bytes.length) return false;
  const fourcc = bytes.toString("latin1", 12, 16);
  return fourcc === "VP8 " || fourcc === "VP8L" || fourcc === "VP8X";
}

function hasImageStructure(mime: string, bytes: Buffer): boolean {
  switch (mime) {
    case "png":
      return hasPngStructure(bytes);
    case "jpeg":
      return hasJpegStructure(bytes);
    case "gif":
      return hasGifStructure(bytes);
    case "webp":
      return hasWebpStructure(bytes);
    default:
      return false;
  }
}

/**
 * Accepts exactly one inline base64 image data URL whose decoded bytes match
 * the declared type. Filesystem, network, and media references are rejected
 * before any native prompt call.
 */
export function parseReplyImage(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) {
    throw new SessionCommsError("image must be a base64 data:image URL.");
  }
  const match = REPLY_IMAGE.exec(value);
  const mime = match?.[1];
  const payload = match?.[2];
  if (mime === undefined || payload === undefined) {
    throw new SessionCommsError("image must be a data:image/(png|jpeg|gif|webp);base64 URL.");
  }
  if (payload.length % 4 !== 0) {
    throw new SessionCommsError("image base64 payload is malformed.");
  }
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const bytes = (payload.length / 4) * 3 - padding;
  if (bytes === 0) {
    throw new SessionCommsError("image base64 payload must not be empty.");
  }
  if (bytes > MAX_REPLY_IMAGE_BYTES) {
    throw new SessionCommsError(`image must not exceed ${MAX_REPLY_IMAGE_BYTES} bytes.`);
  }
  const decoded = Buffer.from(payload, "base64");
  if (decoded.length !== bytes || decoded.toString("base64") !== payload) {
    throw new SessionCommsError("image base64 payload is not canonical.");
  }
  if (!matchesImageType(mime, decoded)) {
    throw new SessionCommsError(`image bytes do not match the declared image/${mime} type.`);
  }
  if (!hasImageStructure(mime, decoded)) {
    throw new SessionCommsError("image data is truncated or structurally invalid.");
  }
  return value;
}

export function parseTargetAndText(text: string): { target: string; body: string } {
  const trimmed = text.trim();
  const space = trimmed.search(/\s/);
  if (space < 1) throw new SessionCommsError("Use: <target> <message>.");
  const target = trimmed.slice(0, space);
  const body = trimmed.slice(space).trim();
  if (!body) throw new SessionCommsError("Message text is required.");
  return { target, body };
}

export function parseAttachments(value: unknown): Attachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new SessionCommsError("attachments must be an array.");
  if (value.length > MAX_ATTACHMENTS) {
    throw new SessionCommsError(`attachments must not contain more than ${MAX_ATTACHMENTS} items.`);
  }
  const attachments: Attachment[] = [];
  let total = 0;
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new SessionCommsError(`attachments[${index}] must be an object.`);
    }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "type" && key !== "name" && key !== "text") {
        throw new SessionCommsError(
          `attachments[${index}] has unsupported field ${quote(key)}. Attachments carry explicit text only.`,
        );
      }
    }
    if (record.type !== "snippet" && record.type !== "context") {
      throw new SessionCommsError(`attachments[${index}].type must be snippet or context.`);
    }
    if (typeof record.text !== "string" || !record.text) {
      throw new SessionCommsError(`attachments[${index}].text is required.`);
    }
    if (record.text.length > MAX_ATTACHMENT_CHARS) {
      throw new SessionCommsError(
        `attachments[${index}].text must not exceed ${MAX_ATTACHMENT_CHARS} characters.`,
      );
    }
    let name: string | undefined;
    if (record.name !== undefined) {
      if (typeof record.name !== "string" || !record.name.trim()) {
        throw new SessionCommsError(`attachments[${index}].name must be a non-empty string.`);
      }
      if (record.name.length > 120) {
        throw new SessionCommsError(`attachments[${index}].name must not exceed 120 characters.`);
      }
      name = record.name;
    }
    total += record.text.length;
    if (total > MAX_TOTAL_ATTACHMENT_CHARS) {
      throw new SessionCommsError(
        `attachment text must not exceed ${MAX_TOTAL_ATTACHMENT_CHARS} characters in total.`,
      );
    }
    attachments.push({ type: record.type, text: record.text, ...(name === undefined ? {} : { name }) });
  }
  return attachments;
}

export function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new SessionCommsError(`${field} must be a string.`);
  return value;
}

export function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SessionCommsError(`${field} must be a finite number.`);
  }
  return value;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new SessionCommsError(`${field} must be a boolean.`);
  return value;
}

export function askTimeout(value: unknown): number {
  const timeout = optionalNumber(value, "timeoutMs") ?? DEFAULT_ASK_TIMEOUT_MS;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_ASK_TIMEOUT_MS) {
    throw new SessionCommsError(`timeoutMs must be an integer from 1 to ${MAX_ASK_TIMEOUT_MS}.`);
  }
  return timeout;
}
