import type { SessionCommsControllerDeps, ToastVariant } from "./controller.js";
import { describeError, isPermissionError } from "./display.js";

export const TITLE = "Session Comms";

export type TextRequest = {
  readonly title: string;
  readonly description: string;
  readonly placeholder: string;
  readonly max: number;
  readonly required: boolean;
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
  readText(options: TextRequest): Promise<string | undefined>;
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
  }

  return {
    deps,
    askTimeoutMs,
    notify,
    fail,
    guard,
    activeSession,
    readText,
    beginAsk,
    endAsk,
    stopWaiting,
    dispose,
  };
}
