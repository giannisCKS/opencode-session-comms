import type { SessionCommsControllerDeps, ToastVariant } from "./controller.js";
import { describeError, isPermissionError } from "./display.js";
import { readClipboardImage, type ReplyImage } from "./reply-clipboard.js";

export const TITLE = "Session Comms";

export type TextRequest = {
  readonly title: string;
  readonly description: string;
  readonly placeholder: string;
  readonly max: number;
  readonly required: boolean;
};

export type ReplyImageCapture = {
  state: "open" | "closed" | "disposed";
  image: ReplyImage | undefined;
  pending: Promise<void> | undefined;
  abort: AbortController | undefined;
  /** False when the reply already has a fixed image, so the clipboard stays off. */
  acceptClipboard: boolean;
};

export type ReplyImageCaptureResult = {
  readonly image: ReplyImage | undefined;
  readonly discardedPending: boolean;
  readonly disposed: boolean;
};

/**
 * Shared controller state: disposition, run guarding, text prompts, and the
 * single local ask wait. Flows use it without owning this lifecycle.
 */
export type ControllerHost = {
  readonly deps: SessionCommsControllerDeps;
  readonly askTimeoutMs: number;
  notify(message: string, variant?: ToastVariant): void;
  fail(error: unknown): void;
  guard(run: () => Promise<void>): Promise<void>;
  activeSession(): string | undefined;
  isDisposed(): boolean;
  readText(options: TextRequest): Promise<string | undefined>;
  replyImageActive(): boolean;
  beginReplyImageCapture(acceptClipboard?: boolean): ReplyImageCapture;
  attachReplyImage(): Promise<boolean>;
  endReplyImageCapture(capture: ReplyImageCapture): Promise<ReplyImageCaptureResult>;
  beginAsk(): AbortController;
  endAsk(controller: AbortController): void;
  stopWaiting(): boolean;
  dispose(): void;
};

export function createHost(
  deps: SessionCommsControllerDeps,
  askTimeoutMs: number,
): ControllerHost {
  let running = false;
  let disposed = false;
  let waiting: AbortController | null = null;
  let replyImage: ReplyImageCapture | null = null;

  function notify(message: string, variant: ToastVariant = "info"): void {
    if (disposed) return;
    deps.toast.show({ title: TITLE, message, variant });
  }

  function fail(error: unknown): void {
    const detail = describeError(error);
    const suffix = isPermissionError(error)
      ? " Permission was denied, so nothing was sent."
      : "";
    notify(`${detail}${suffix}`, "error");
  }

  async function guard(run: () => Promise<void>): Promise<void> {
    if (disposed || running) return;
    running = true;
    try {
      await run();
    } catch (error) {
      fail(error);
    } finally {
      running = false;
    }
  }

  function activeSession(): string | undefined {
    const sessionID = deps.activeSession();
    if (sessionID) return sessionID;
    notify("No active session. Open or focus a session, then run Session Comms again.", "warning");
    return undefined;
  }

  function isDisposed(): boolean {
    return disposed;
  }

  async function readText(options: TextRequest): Promise<string | undefined> {
    const value = await deps.dialog.prompt({
      title: options.title,
      description: options.description,
      placeholder: options.placeholder,
    });
    if (value === undefined) return undefined;
    const text = value.trim();
    if (text.length === 0) {
      if (!options.required) return "";
      await deps.dialog.alert({
        title: TITLE,
        message: "Text is required. Nothing was sent.",
      });
      return undefined;
    }
    if (text.length > options.max) {
      await deps.dialog.alert({
        title: TITLE,
        message: `Text is too long. Keep it under ${options.max} characters. Nothing was sent.`,
      });
      return undefined;
    }
    return text;
  }

  function replyImageActive(): boolean {
    return replyImage !== null && replyImage.state === "open";
  }

  function beginReplyImageCapture(acceptClipboard = true): ReplyImageCapture {
    if (replyImage) {
      replyImage.state = "closed";
      replyImage.abort?.abort();
    }
    const capture: ReplyImageCapture = {
      state: "open",
      image: undefined,
      pending: undefined,
      abort: undefined,
      acceptClipboard,
    };
    replyImage = capture;
    return capture;
  }

  async function attachReplyImage(): Promise<boolean> {
    const capture = replyImage;
    if (!capture || capture.state !== "open") return false;
    if (!capture.acceptClipboard) {
      notify(
        "This reply already uses the image from the request, so the clipboard is not read.",
        "info",
      );
      return true;
    }
    if (capture.pending) {
      notify("An image is still being read. Wait for it to finish, then submit the reply.", "info");
      return true;
    }
    if (capture.image) {
      notify("One image is already attached. Finish or cancel this reply to choose another.", "warning");
      return true;
    }

    const abort = new AbortController();
    capture.abort = abort;
    let task: Promise<void>;
    task = (async () => {
      const result = await (deps.readClipboardImage ?? readClipboardImage)({
        signal: abort.signal,
      });
      // End/cancel/dispose detaches the capture; late results are discarded.
      if (capture.state !== "open") return;
      // Settle before showing feedback: the user can submit as soon as it appears.
      capture.pending = undefined;
      capture.abort = undefined;
      if (result.status === "attached") {
        capture.image = result.image;
        notify("Image attached. It is sent only when you submit the reply.", "success");
        return;
      }
      notify(
        result.message,
        result.status === "unavailable" || result.status === "unsupported" ? "warning" : "error",
      );
    })()
      .catch(() => {
        if (capture.state !== "open") return;
        capture.pending = undefined;
        capture.abort = undefined;
        notify(
          "Image was not attached. Nothing was sent yet. Send the reply as text or try again.",
          "error",
        );
      })
      .finally(() => {
        if (capture.pending === task) {
          capture.pending = undefined;
          capture.abort = undefined;
        }
      });
    capture.pending = task;
    await task;
    return true;
  }

  async function endReplyImageCapture(
    capture: ReplyImageCapture,
  ): Promise<ReplyImageCaptureResult> {
    const disposed = capture.state === "disposed";
    const pending = capture.pending;
    // Detach without waiting: a host clipboard read that ignores abort must
    // not hold the dialog open, and its late result must not be attached.
    capture.pending = undefined;
    capture.abort?.abort();
    capture.abort = undefined;
    if (!disposed) capture.state = "closed";
    if (replyImage === capture) replyImage = null;
    const image = disposed ? undefined : capture.image;
    capture.image = undefined;
    return { image, discardedPending: pending !== undefined, disposed };
  }

  function beginAsk(): AbortController {
    const controller = new AbortController();
    waiting = controller;
    return controller;
  }

  function endAsk(controller: AbortController): void {
    if (waiting === controller) waiting = null;
  }

  function stopWaiting(): boolean {
    if (!waiting) return false;
    const controller = waiting;
    waiting = null;
    controller.abort();
    return true;
  }

  function dispose(): void {
    disposed = true;
    if (waiting) {
      const controller = waiting;
      waiting = null;
      controller.abort();
    }
    if (replyImage) {
      const capture = replyImage;
      replyImage = null;
      capture.state = "disposed";
      capture.image = undefined;
      capture.pending = undefined;
      capture.abort?.abort();
    }
  }

  return {
    deps,
    askTimeoutMs,
    notify,
    fail,
    guard,
    activeSession,
    isDisposed,
    readText,
    replyImageActive,
    beginReplyImageCapture,
    attachReplyImage,
    endReplyImageCapture,
    beginAsk,
    endAsk,
    stopWaiting,
    dispose,
  };
}
