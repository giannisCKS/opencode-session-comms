import { DEFAULT_ASK_TIMEOUT_MS, MAX_ASK_TIMEOUT_MS } from "../rpc.js";
import type {
  AcknowledgeInput,
  AcknowledgeOutput,
  AskInput,
  AskOutput,
  CancelInput,
  CancelOutput,
  HandoverInput,
  HandoverOutput,
  ListInput,
  ListOutput,
  PendingInput,
  PendingOutput,
  ReplyInput,
  ReplyOutput,
  SendInput,
  SendOutput,
} from "../rpc.js";
import { askFlow, handoverFlow, messageFlow } from "./controller-compose.js";
import { createHost } from "./controller-host.js";
import { cancelOutgoingFlow, inboxFlow, receiptsFlow } from "./controller-inbox.js";
import type { ReplyImageResult } from "./reply-clipboard.js";
import { chooseAction, pickPeer } from "./controller-picker.js";

export type ToastVariant = "info" | "success" | "warning" | "error";

export type SelectOption<Value> = {
  readonly title: string;
  readonly value: Value;
  readonly description?: string;
  readonly category?: string;
  readonly disabled?: boolean;
};

export type DialogPort = {
  select<Value>(options: {
    readonly title: string;
    readonly placeholder?: string;
    readonly options: readonly SelectOption<Value>[];
    readonly current?: Value;
    readonly search?: (
      query: string,
      options: readonly SelectOption<Value>[],
    ) => readonly SelectOption<Value>[];
  }): Promise<Value | undefined>;
  prompt(options: {
    readonly title: string;
    readonly description?: string;
    readonly placeholder?: string;
    readonly value?: string;
  }): Promise<string | undefined>;
  confirm(options: {
    readonly title: string;
    readonly message: string;
    readonly label?: { readonly confirm?: string; readonly cancel?: string };
  }): Promise<boolean | undefined>;
  alert(options: { readonly title: string; readonly message: string }): Promise<void>;
};

export type ToastPort = {
  show(options: {
    readonly title?: string;
    readonly message: string;
    readonly variant?: ToastVariant;
    readonly duration?: number;
  }): void;
};

/**
 * Narrow view of the typed plugin RPC client. The host builds it with
 * `context.client.rpc(sessionCommsRpc)`.
 */
export interface SessionCommsRpcPort {
  list(input: ListInput): Promise<ListOutput>;
  pending(input: PendingInput): Promise<PendingOutput>;
  send(input: SendInput): Promise<SendOutput>;
  ask(input: AskInput, options?: { readonly signal?: AbortSignal }): Promise<AskOutput>;
  reply(input: ReplyInput): Promise<ReplyOutput>;
  acknowledge(input: AcknowledgeInput): Promise<AcknowledgeOutput>;
  cancel(input: CancelInput): Promise<CancelOutput>;
  handover(input: HandoverInput): Promise<HandoverOutput>;
}

export interface SessionCommsControllerDeps {
  readonly rpc: SessionCommsRpcPort;
  readonly dialog: DialogPort;
  readonly toast: ToastPort;
  /** Resolves the active TUI session from host navigation state. */
  readonly activeSession: () => string | undefined;
  /** Optional host path formatter, for example `context.ui.format.path`. */
  readonly formatPath?: (value: string) => string;
  /** Optional ask wait bound. Invalid values fall back to the shared default. */
  readonly askTimeoutMs?: number;
  /** Test seam for the host clipboard; production uses the OpenTUI host module. */
  readonly readClipboardImage?: (options: {
    readonly signal?: AbortSignal;
  }) => Promise<ReplyImageResult>;
}

export interface SessionCommsController {
  /** Opens the picker: message, ask, handover, incoming requests, or receipts. */
  open(): Promise<void>;
  /** True while a reply prompt can accept one image. */
  replyImageActive(): boolean;
  /** Reads one clipboard image for the open reply. Returns false when no reply is open. */
  attachReplyImage(): Promise<boolean>;
  /** Stops the local ask wait. Returns false when no ask is waiting. */
  stopWaiting(): boolean;
  dispose(): void;
}

export function resolveAskTimeout(value: unknown): number {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_ASK_TIMEOUT_MS
  ) {
    return value;
  }
  return DEFAULT_ASK_TIMEOUT_MS;
}

export function createController(deps: SessionCommsControllerDeps): SessionCommsController {
  const host = createHost(deps, resolveAskTimeout(deps.askTimeoutMs));

  async function open(): Promise<void> {
    const self = host.activeSession();
    if (!self) return;

    const choice = await chooseAction(host);
    if (choice === undefined) return;

    if (choice === "inbox") {
      await inboxFlow(host, self);
      return;
    }
    if (choice === "cancel-outgoing") {
      await cancelOutgoingFlow(host, self);
      return;
    }
    if (choice === "receipts") {
      await receiptsFlow(host, self);
      return;
    }

    const peer = await pickPeer(host, self);
    if (!peer) return;
    if (choice === "ask") {
      await askFlow(host, self, peer);
      return;
    }
    if (choice === "handover") {
      await handoverFlow(host, self, peer);
      return;
    }
    await messageFlow(host, self, peer);
  }

  return {
    open: () => host.guard(open),
    replyImageActive: () => host.replyImageActive(),
    attachReplyImage: () => host.attachReplyImage(),
    stopWaiting: () => host.stopWaiting(),
    dispose: () => host.dispose(),
  };
}
