import { randomUUID } from "node:crypto";
import {
  DEFAULT_ASK_TIMEOUT_MS,
  MAX_ASK_TIMEOUT_MS,
  MAX_ATTACHMENT_CHARS,
  MAX_ATTACHMENTS,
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
