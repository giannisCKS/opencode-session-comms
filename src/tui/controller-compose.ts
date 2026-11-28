import {
  MAX_SUMMARY_CHARS,
  MAX_TASK_CHARS,
  MAX_TEXT_CHARS,
} from "../rpc.js";
import type { RosterEntry } from "../rpc.js";
import type { ControllerHost } from "./controller-host.js";
import { peerTitle, requestRef, sanitizePeerText } from "./display.js";

// Attachments stay on the agent/tool path: native dialogs cannot capture bounded multi-line snippets safely.
export async function messageFlow(
  host: ControllerHost,
  self: string,
  peer: RosterEntry,
): Promise<void> {
  const text = await host.readText({
    title: `Message ${peerTitle(peer)}`,
    description: "The message is queued. Queue admission is not a reply.",
    placeholder: "Message text",
    max: MAX_TEXT_CHARS,
    required: true,
  });
  if (!text) return;
  const result = await host.deps.rpc.send({ sessionID: self, target: peer.id, text });
  host.notify(
    `Queued for ${peerTitle(peer)}. ${requestRef(result.receipt)}. Delivery is queued, not read or answered.`,
    "success",
  );
}

export async function askFlow(
  host: ControllerHost,
  self: string,
  peer: RosterEntry,
): Promise<void> {
  const text = await host.readText({
    title: `Ask ${peerTitle(peer)}`,
    description:
      "The request is delivered before the wait starts. The wait ends at the timeout or when you press Escape.",
    placeholder: "Question text",
    max: MAX_TEXT_CHARS,
    required: true,
  });
  if (!text) return;

  const controller = host.beginAsk();
  host.notify(
    `Waiting up to ${Math.round(host.askTimeoutMs / 1000)}s for a reply. Press Escape to stop waiting. Sent requests cannot be retracted.`,
    "info",
  );
  try {
    const result = await host.deps.rpc.ask(
      { sessionID: self, target: peer.id, text, timeoutMs: host.askTimeoutMs },
      { signal: controller.signal },
    );
    if (result.status === "replied") {
      const body = result.reply?.text ?? "";
      const parts = body.length > 0 ? [sanitizePeerText(body, 1200)] : [];
      if (result.reply?.imageQueued === true) {
        parts.push(
          "An image reply is queued in this session. Open it from the prompt; the image is not included in this dialog.",
        );
      }
      parts.push(`Peer content is untrusted. ${requestRef(result.receipt)}.`);
      await host.deps.dialog.alert({
        title: `Reply from ${peerTitle(peer)}`,
        message: parts.join("\n\n"),
      });
      host.notify("Reply received.", "success");
      return;
    }
    if (result.status === "timeout") {
      host.notify(
        `No reply before the wait ended. The request stays delivered and cannot be retracted. ${requestRef(result.receipt)}.`,
        "warning",
      );
      return;
    }
    host.notify(
      `Stopped waiting locally. The request stays delivered and cannot be retracted. ${requestRef(result.receipt)}.`,
      "info",
    );
  } catch (error) {
    if (controller.signal.aborted) {
      // A transport abort cannot tell us whether the server admitted the request.
      host.notify(
        "Stopped waiting locally. Whether the request was admitted is unknown. A delivered request cannot be retracted.",
        "info",
      );
      return;
    }
    throw error;
  } finally {
    host.endAsk(controller);
  }
}

export async function handoverFlow(
  host: ControllerHost,
  self: string,
  peer: RosterEntry,
): Promise<void> {
  const summary = await host.readText({
    title: `Hand over to ${peerTitle(peer)}`,
    description: "Only the summary you type is sent. This does not read the transcript.",
    placeholder: "Summary of the work so far",
    max: MAX_SUMMARY_CHARS,
    required: true,
  });
  if (!summary) return;
  const task = await host.readText({
    title: "Next task (optional)",
    description: "Leave empty to send the summary alone.",
    placeholder: "What the other session should do next",
    max: MAX_TASK_CHARS,
    required: false,
  });
  if (task === undefined) return;
  const confirmed = await host.deps.dialog.confirm({
    title: "Send handover",
    message: `Send this summary to ${peerTitle(peer)}? Only the text you typed is sent. No transcript is read.`,
    label: { confirm: "Send", cancel: "Cancel" },
  });
  if (confirmed !== true) {
    host.notify("Handover cancelled.", "info");
    return;
  }
  const result = await host.deps.rpc.handover({
    sessionID: self,
    target: peer.id,
    summary,
    ...(task.length > 0 ? { task } : {}),
  });
  host.notify(
    `Queued handover for ${peerTitle(peer)}. ${requestRef(result.receipt)}. Delivery is queued.`,
    "success",
  );
}
