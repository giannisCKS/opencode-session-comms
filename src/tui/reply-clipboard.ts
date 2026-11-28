import { MAX_REPLY_IMAGE_BYTES } from "../rpc.js";

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
type ImageMime = (typeof IMAGE_TYPES)[number];

export type ReplyImage = {
  readonly dataUrl: string;
  readonly mime: ImageMime;
  readonly bytes: number;
};

export type ReplyImageResult =
  | { readonly status: "attached"; readonly image: ReplyImage }
  | {
      readonly status:
        | "empty"
        | "unsupported"
        | "cancelled"
        | "timed-out"
        | "limit-exceeded"
        | "unavailable"
        | "failed";
      readonly message: string;
    };

type ClipboardReadResult =
  | {
      readonly status: "read";
      readonly representation: {
        readonly mimeType: string;
        readonly bytes: Uint8Array;
      };
    }
  | { readonly status: "empty" | "unsupported" | "cancelled" | "timed-out" | "limit-exceeded" }
  | { readonly status: "failed"; readonly error: Error };

type HostClipboard = {
  read(options: {
    readonly preferredTypes: readonly [string, ...string[]];
    readonly signal?: AbortSignal;
  }): Promise<ClipboardReadResult>;
  dispose(): Promise<void>;
};

type CoreModule = {
  readonly createHostClipboard?: (options?: {
    readonly maxReadBytes?: number;
  }) => HostClipboard;
};

export type CoreLoader = () => Promise<CoreModule>;

// OpenCode installs its OpenTUI core as a host runtime module. The specifier
// must stay literal so the TUI host's module rewrite can resolve it.
async function defaultLoadCore(): Promise<CoreModule> {
  // @ts-ignore: supplied by the OpenCode TUI host, not an install-time dependency.
  return (await import("@opentui/core")) as CoreModule;
}

const UNAVAILABLE = "Image attach is unavailable in this TUI. Send the reply as text. Nothing was attached.";

function unavailable(): ReplyImageResult {
  return { status: "unavailable", message: UNAVAILABLE };
}

function isImageMime(value: string): value is ImageMime {
  return (IMAGE_TYPES as readonly string[]).includes(value);
}

function maxMiB(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

export async function readClipboardImage(
  options: {
    readonly signal?: AbortSignal;
    readonly maxBytes?: number;
    readonly loadCore?: CoreLoader;
  } = {},
): Promise<ReplyImageResult> {
  if (options.signal?.aborted) {
    return { status: "cancelled", message: "Clipboard image read was cancelled. Nothing was attached." };
  }

  const maxBytes = options.maxBytes ?? MAX_REPLY_IMAGE_BYTES;
  let core: CoreModule;
  try {
    core = await (options.loadCore ?? defaultLoadCore)();
  } catch {
    return unavailable();
  }

  if (typeof core.createHostClipboard !== "function") {
    return unavailable();
  }

  let host: HostClipboard;
  try {
    host = core.createHostClipboard({ maxReadBytes: maxBytes });
  } catch {
    return unavailable();
  }

  try {
    const readOptions = options.signal
      ? { preferredTypes: IMAGE_TYPES, signal: options.signal }
      : { preferredTypes: IMAGE_TYPES };
    const result = await host.read(readOptions);

    if (options.signal?.aborted) {
      return { status: "cancelled", message: "Clipboard image read was cancelled. Nothing was attached." };
    }

    if (result.status !== "read") {
      if (result.status === "empty") {
        return {
          status: "empty",
          message: "No image is on the clipboard. Copy an image and press Alt+V again. Nothing was attached.",
        };
      }
      if (result.status === "unsupported") {
        return {
          status: "unsupported",
          message:
            "This terminal or platform cannot read clipboard images. Send the reply as text. Nothing was attached.",
        };
      }
      if (result.status === "timed-out") {
        return {
          status: "timed-out",
          message: "Clipboard image read timed out. Nothing was attached. Try again or send text.",
        };
      }
      if (result.status === "limit-exceeded") {
        return {
          status: "limit-exceeded",
          message: `Clipboard image exceeds the ${maxMiB(maxBytes)} MiB reply limit. Nothing was attached.`,
        };
      }
      if (result.status === "failed") {
        return {
          status: "failed",
          message: "Clipboard image read failed. Nothing was attached. Send text or try again.",
        };
      }
      return { status: "cancelled", message: "Clipboard image read was cancelled. Nothing was attached." };
    }

    const mimeType = result.representation.mimeType.toLowerCase();
    if (!isImageMime(mimeType)) {
      return {
        status: "unsupported",
        message:
          "The clipboard image type is not supported. Use PNG, JPEG, GIF, or WebP. Nothing was attached.",
      };
    }

    const bytes = result.representation.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      return { status: "empty", message: "The clipboard image was empty. Nothing was attached." };
    }
    if (bytes.byteLength > maxBytes) {
      return {
        status: "limit-exceeded",
        message: `Clipboard image exceeds the ${maxMiB(maxBytes)} MiB reply limit. Nothing was attached.`,
      };
    }

    return {
      status: "attached",
      image: {
        dataUrl: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
        mime: mimeType,
        bytes: bytes.byteLength,
      },
    };
  } catch {
    return {
      status: "failed",
      message: "Clipboard image read failed. Nothing was attached. Send text or try again.",
    };
  } finally {
    await host.dispose().catch(() => {});
  }
}
