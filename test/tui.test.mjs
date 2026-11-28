import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ASK_TIMEOUT_MS,
  MAX_ASK_TIMEOUT_MS,
  MAX_REPLY_IMAGE_BYTES,
  MAX_TEXT_CHARS,
} from "../dist/rpc.js";
import { createController, resolveAskTimeout } from "../dist/tui/controller.js";
import { readClipboardImage } from "../dist/tui/reply-clipboard.js";
import {
  describeError,
  peerTitle,
  receiptLine,
  sanitizePeerText,
} from "../dist/tui/display.js";
import { resolveActiveSession } from "../dist/tui/session.js";
import {
  createPresencePublisher,
  presenceSnapshot,
} from "../dist/tui/presence.js";
import tuiPlugin from "../dist/tui/index.js";

const SELF = "ses_self";
const PEER = "ses_peer";

function receipt(overrides = {}) {
  return {
    requestId: "req_0123456789abcdef",
    kind: "message",
    from: PEER,
    to: SELF,
    state: "admitted",
    createdAt: 1760000000000,
    ...overrides,
  };
}

function rosterEntry(id, overrides = {}) {
  return {
    id,
    title: id,
    directory: `/repo/${id}`,
    state: "idle",
    created: 1,
    updated: 2,
    ...overrides,
  };
}

function makeHarness(options = {}) {
  const dialog = {
    selects: [],
    prompts: [],
    confirms: [],
    alerts: [],
    selectResponses: [],
    promptResponses: [],
    confirmResponses: [],
    async select(input) {
      this.selects.push(input);
      return this.selectResponses.shift();
    },
    async prompt(input) {
      this.prompts.push(input);
      return this.promptResponses.shift();
    },
    async confirm(input) {
      this.confirms.push(input);
      const next = this.confirmResponses.shift();
      return next === undefined ? true : next;
    },
    async alert(input) {
      this.alerts.push(input);
    },
  };

  const calls = [];
  const rpc = {
    async list(input) {
      calls.push(["list", input]);
      if (options.failList) throw options.failList;
      return { sessions: options.sessions ?? [] };
    },
    async pending(input) {
      calls.push(["pending", input]);
      if (options.failPending) throw options.failPending;
      return options.pending ?? { outgoing: [], incoming: [] };
    },
    async send(input) {
      calls.push(["send", input]);
      if (options.failSend) throw options.failSend;
      return { receipt: options.sendReceipt ?? receipt(), admission: "queued" };
    },
    async ask(input, callOptions) {
      calls.push(["ask", input, callOptions]);
      if (options.askImpl) return options.askImpl(input, callOptions);
      return {
        requestId: "req_ask0001",
        status: "replied",
        reply: { text: "Answer from peer", attachments: [] },
        receipt: receipt({ requestId: "req_ask0001", kind: "ask", state: "replied" }),
      };
    },
    async reply(input) {
      calls.push(["reply", input]);
      if (options.failReply) throw options.failReply;
      return options.replyResult ?? { receipt: receipt({ state: "replied" }), delivered: "queued" };
    },
    async acknowledge(input) {
      calls.push(["acknowledge", input]);
      if (options.failAcknowledge) throw options.failAcknowledge;
      return options.ackResult ?? { receipt: receipt({ state: "acknowledged" }), duplicate: false };
    },
    async cancel(input) {
      calls.push(["cancel", input]);
      if (options.failCancel) throw options.failCancel;
      return (
        options.cancelResult ?? {
          receipt: receipt({ state: "cancel-requested" }),
          retracted: false,
          noticeDelivered: true,
          duplicate: false,
        }
      );
    },
    async handover(input) {
      calls.push(["handover", input]);
      if (options.failHandover) throw options.failHandover;
      return {
        receipt: options.handoverReceipt ?? receipt({ kind: "handover" }),
        admission: "queued",
      };
    },
  };

  const toasts = [];
  const toast = {
    show(input) {
      toasts.push(input);
    },
  };

  let activeSession = "activeSession" in options ? options.activeSession : SELF;
  const controller = createController({
    rpc,
    dialog,
    toast,
    activeSession: () =>
      typeof activeSession === "function" ? activeSession() : activeSession,
    ...(options.formatPath === undefined ? {} : { formatPath: options.formatPath }),
    ...(options.askTimeoutMs === undefined ? {} : { askTimeoutMs: options.askTimeoutMs }),
    ...(options.readClipboardImage === undefined
      ? {}
      : { readClipboardImage: options.readClipboardImage }),
  });

  return {
    controller,
    dialog,
    rpc,
    calls,
    toasts,
    setActiveSession(value) {
      activeSession = value;
    },
    callsOf(name) {
      return calls.filter((call) => call[0] === name);
    },
  };
}

test("message flow excludes self and archived peers, sanitizes labels, and sends", async () => {
  const harness = makeHarness({
    sessions: [
      rosterEntry(SELF, { title: "Self" }),
      rosterEntry(PEER, { title: "Peer\n\u001b[31mRed", state: "busy", directory: "/repo/peer\n" }),
      rosterEntry("ses_arch", { state: "archived" }),
    ],
    formatPath: (value) => value.replaceAll("/repo/", "~/"),
  });
  harness.dialog.selectResponses.push("message", PEER);
  harness.dialog.promptResponses.push("  hello peer  ");

  await harness.controller.open();

  assert.equal(harness.dialog.selects.length, 2);
  const peerOptions = harness.dialog.selects[1].options;
  assert.deepEqual(peerOptions.map((option) => option.value), [PEER]);
  assert.equal(peerOptions[0].title, "Peer [31mRed");
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(peerOptions[0].title));
  assert.equal(peerOptions[0].description, "busy · ~/peer");

  const search = harness.dialog.selects[1].search;
  assert.equal(search("red", peerOptions).length, 1);
  assert.equal(search("missing", peerOptions).length, 0);
  assert.equal(search("", peerOptions).length, 1);

  assert.deepEqual(harness.callsOf("send")[0][1], {
    sessionID: SELF,
    target: PEER,
    text: "hello peer",
  });
  assert.equal(harness.toasts.at(-1).variant, "success");
  assert.match(harness.toasts.at(-1).message, /Queued for Peer \[31mRed/);
});

test("no active session stops before any picker or RPC call", async () => {
  const harness = makeHarness({ activeSession: undefined });
  await harness.controller.open();
  assert.equal(harness.dialog.selects.length, 0);
  assert.equal(harness.calls.length, 0);
  assert.equal(harness.toasts[0].variant, "warning");
  assert.match(harness.toasts[0].message, /No active session/);
});

test("picker escape returns silently and sends nothing", async () => {
  const harness = makeHarness({ sessions: [rosterEntry(PEER)] });
  harness.dialog.selectResponses.push("message", undefined);
  await harness.controller.open();
  assert.equal(harness.callsOf("send").length, 0);
  assert.equal(harness.toasts.length, 0);
});

test("list failure is shown as an error toast", async () => {
  const harness = makeHarness({
    failList: { type: "rpc.internal", message: "rpc unavailable" },
  });
  harness.dialog.selectResponses.push("message");
  await harness.controller.open();
  assert.equal(harness.callsOf("send").length, 0);
  assert.equal(harness.toasts.at(-1).variant, "error");
  assert.match(harness.toasts.at(-1).message, /rpc unavailable/);
});

test("permission denial is displayed and does not claim delivery", async () => {
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    failSend: new Error("permission denied by policy"),
  });
  harness.dialog.selectResponses.push("message", PEER);
  harness.dialog.promptResponses.push("hello");
  await harness.controller.open();
  assert.equal(harness.toasts.at(-1).variant, "error");
  assert.match(harness.toasts.at(-1).message, /permission denied by policy/);
  assert.match(harness.toasts.at(-1).message, /nothing was sent/);
});

test("ask stop-wait aborts only the local wait and keeps retraction explicit", async () => {
  let started;
  const askStarted = new Promise((resolve) => {
    started = resolve;
  });
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    askImpl: (_input, callOptions) => {
      started();
      return new Promise((_resolve, reject) => {
        callOptions.signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    },
  });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");

  const run = harness.controller.open();
  await askStarted;
  assert.equal(harness.controller.stopWaiting(), true);
  await run;

  assert.ok(harness.callsOf("ask")[0][2].signal instanceof AbortSignal);
  const last = harness.toasts.at(-1);
  assert.equal(last.variant, "info");
  assert.match(last.message, /Stopped waiting locally/);
  assert.match(last.message, /Whether the request was admitted is unknown/);
  assert.match(last.message, /cannot be retracted/);
  assert.ok(!/stays delivered/.test(last.message));
  assert.equal(harness.controller.stopWaiting(), false);
});

test("server-reported aborted ask keeps the known delivery wording", async () => {
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    askImpl: async () => ({
      requestId: "req_abort001",
      status: "aborted",
      reply: null,
      receipt: receipt({ requestId: "req_abort001", kind: "ask", state: "admitted" }),
    }),
  });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");
  await harness.controller.open();
  assert.equal(harness.toasts.at(-1).variant, "info");
  assert.match(harness.toasts.at(-1).message, /stays delivered and cannot be retracted/);
  assert.match(harness.toasts.at(-1).message, /req_abort001/);
});

test("replied ask shows peer reply with an untrusted label", async () => {
  const harness = makeHarness({ sessions: [rosterEntry(PEER)] });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");
  await harness.controller.open();
  assert.match(harness.dialog.alerts.at(-1).message, /Answer from peer/);
  assert.match(harness.dialog.alerts.at(-1).message, /Peer content is untrusted/);
  assert.equal(harness.toasts.at(-1).message, "Reply received.");
});

test("ask timeout reports the wait ended but delivery stays", async () => {
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    askImpl: async () => ({
      requestId: "req_timeout1",
      status: "timeout",
      reply: null,
      receipt: receipt({ requestId: "req_timeout1", kind: "ask", state: "admitted" }),
    }),
  });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");
  await harness.controller.open();
  assert.equal(harness.toasts.at(-1).variant, "warning");
  assert.match(harness.toasts.at(-1).message, /No reply before the wait ended/);
  assert.match(harness.toasts.at(-1).message, /cannot be retracted/);
});

test("incoming requests hide resolved receipts and acknowledge means observed", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [
        receipt({ requestId: "req_open0001", kind: "ask", state: "admitted" }),
        receipt({ requestId: "req_done0002", state: "replied" }),
        receipt({ requestId: "req_failed03", state: "failed" }),
      ],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_open0001", "acknowledge");
  harness.dialog.confirmResponses.push(true);
  await harness.controller.open();

  const requestOptions = harness.dialog.selects[1].options;
  assert.deepEqual(requestOptions.map((option) => option.value), ["req_open0001"]);
  const actionOptions = harness.dialog.selects[2].options;
  assert.deepEqual(actionOptions.map((option) => option.value), ["reply", "acknowledge"]);
  assert.match(harness.dialog.confirms.at(-1).message, /does not mean you completed it/);
  assert.deepEqual(harness.callsOf("acknowledge")[0][1], {
    sessionID: SELF,
    replyTo: "req_open0001",
  });
  assert.match(harness.toasts.at(-1).message, /not completion/);
});

test("recipient side never offers or executes cancellation", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_cancel01" })] },
  });
  harness.dialog.selectResponses.push("inbox", "req_cancel01", "cancel");
  await harness.controller.open();

  const actionOptions = harness.dialog.selects[2].options;
  assert.deepEqual(actionOptions.map((option) => option.value), ["reply", "acknowledge"]);
  assert.equal(harness.dialog.confirms.length, 0);
  assert.equal(harness.callsOf("cancel").length, 0);
  assert.equal(harness.toasts.length, 0);
});

test("incoming receipts addressed to another session are not offered", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_foreign01", to: "ses_other" })],
    },
  });
  harness.dialog.selectResponses.push("inbox");
  await harness.controller.open();
  assert.equal(harness.dialog.selects.length, 1);
  assert.match(harness.toasts.at(-1).message, /No incoming requests/);
});

test("outgoing cancellation uses the active sender session ID", async () => {
  const harness = makeHarness({
    pending: {
      incoming: [],
      outgoing: [
        receipt({ requestId: "req_owned001", from: SELF, to: PEER, state: "admitted" }),
      ],
    },
  });
  harness.dialog.selectResponses.push("cancel-outgoing", "req_owned001");
  harness.dialog.confirmResponses.push(true);
  await harness.controller.open();

  assert.match(harness.dialog.confirms.at(-1).message, /records a request only/);
  assert.match(harness.dialog.confirms.at(-1).message, /cannot retract/);
  assert.deepEqual(harness.callsOf("cancel")[0][1], {
    sessionID: SELF,
    replyTo: "req_owned001",
  });
  assert.match(harness.toasts.at(-1).message, /retracted=false/);
  assert.match(harness.toasts.at(-1).message, /cannot be undone/);
});

test("outgoing receipts owned by another session or already handled are not offered", async () => {
  const harness = makeHarness({
    pending: {
      incoming: [],
      outgoing: [
        receipt({ requestId: "req_foreign02", from: "ses_other", to: SELF, state: "admitted" }),
        receipt({ requestId: "req_replied02", from: SELF, to: PEER, state: "replied" }),
        receipt({
          requestId: "req_canceled2",
          from: SELF,
          to: PEER,
          state: "cancel-requested",
        }),
      ],
    },
  });
  harness.dialog.selectResponses.push("cancel-outgoing");
  await harness.controller.open();

  assert.equal(harness.dialog.selects.length, 1);
  assert.equal(harness.dialog.confirms.length, 0);
  assert.equal(harness.callsOf("cancel").length, 0);
  assert.match(harness.toasts.at(-1).message, /No outgoing requests can be cancelled/);
});

test("cancellation without a delivered notice does not claim the request stopped", async () => {
  const harness = makeHarness({
    pending: {
      incoming: [],
      outgoing: [
        receipt({ requestId: "req_race0001", from: SELF, to: PEER, state: "admitted" }),
      ],
    },
    cancelResult: {
      receipt: receipt({ requestId: "req_race0001", from: SELF, to: PEER, state: "replied" }),
      retracted: false,
      noticeDelivered: false,
      duplicate: false,
    },
  });
  harness.dialog.selectResponses.push("cancel-outgoing", "req_race0001");
  harness.dialog.confirmResponses.push(true);
  await harness.controller.open();

  assert.match(harness.toasts.at(-1).message, /no notice was sent/);
  assert.match(harness.toasts.at(-1).message, /may already be handled/);
  assert.match(harness.toasts.at(-1).message, /retracted=false/);
});

test("inbox reply reports whether it reached a waiting ask", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_reply001", kind: "ask" })] },
    replyResult: {
      receipt: receipt({ requestId: "req_reply001", state: "replied" }),
      delivered: "waiting-ask",
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_reply001", "reply");
  harness.dialog.promptResponses.push("here is the answer");
  await harness.controller.open();

  assert.deepEqual(harness.callsOf("reply")[0][1], {
    sessionID: SELF,
    replyTo: "req_reply001",
    text: "here is the answer",
  });
  assert.match(harness.toasts.at(-1).message, /handed to the waiting ask/);
});

function attachedImage(dataUrl = "data:image/png;base64,iVBORw==") {
  return {
    status: "attached",
    image: { dataUrl, mime: "image/png", bytes: 4 },
  };
}

function stagedImage(requestId, overrides = {}) {
  return {
    requestId,
    token: `tok_${requestId}`,
    messageID: "msg_original0001",
    imageIndex: 2,
    mime: "image/png",
    ...overrides,
  };
}

test("reply attaches one clipboard image and sends an image-only reply", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image001", kind: "ask" })] },
    readClipboardImage: async () => attachedImage(),
  });
  harness.dialog.selectResponses.push("inbox", "req_image001", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    assert.equal(await harness.controller.attachReplyImage(), true);
    return "   ";
  };

  await harness.controller.open();

  assert.match(harness.dialog.prompts[0].description, /Alt\+V/);
  assert.deepEqual(harness.callsOf("reply")[0][1], {
    sessionID: SELF,
    replyTo: "req_image001",
    text: "",
    image: "data:image/png;base64,iVBORw==",
  });
  assert.match(harness.toasts.at(-2).message, /Image attached/);
  assert.match(harness.toasts.at(-1).message, /Reply queued as a message/);
});

test("reply sends text and one clipboard image together", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image002", kind: "ask" })] },
    readClipboardImage: async () => attachedImage(),
  });
  harness.dialog.selectResponses.push("inbox", "req_image002", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    return "  see the screenshot  ";
  };

  await harness.controller.open();

  assert.deepEqual(harness.callsOf("reply")[0][1], {
    sessionID: SELF,
    replyTo: "req_image002",
    text: "see the screenshot",
    image: "data:image/png;base64,iVBORw==",
  });
});

test("unavailable clipboard keeps text-only reply and explains the failure", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image003", kind: "ask" })] },
    readClipboardImage: async () => ({
      status: "unavailable",
      message: "Image attach is unavailable in this TUI. Send the reply as text. Nothing was attached.",
    }),
  });
  harness.dialog.selectResponses.push("inbox", "req_image003", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    return "text only";
  };

  await harness.controller.open();

  assert.deepEqual(harness.callsOf("reply")[0][1], {
    sessionID: SELF,
    replyTo: "req_image003",
    text: "text only",
  });
  const warning = harness.toasts.find((toast) => /unavailable/.test(toast.message));
  assert.equal(warning.variant, "warning");
  assert.match(warning.message, /Send the reply as text/);
});

test("one image only: a second capture is ignored", async () => {
  let reads = 0;
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image004", kind: "ask" })] },
    readClipboardImage: async () => {
      reads += 1;
      return attachedImage();
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_image004", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    await harness.controller.attachReplyImage();
    return "";
  };

  await harness.controller.open();

  assert.equal(reads, 1);
  assert.match(harness.toasts.at(-2).message, /One image is already attached/);
  assert.equal(harness.callsOf("reply")[0][1].image, "data:image/png;base64,iVBORw==");
});

test("cancelled reply discards an attached image", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image005", kind: "ask" })] },
    readClipboardImage: async () => attachedImage(),
  });
  harness.dialog.selectResponses.push("inbox", "req_image005", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    return undefined;
  };

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
});

test("closing while capture is pending sends nothing and discards the result", async () => {
  let release;
  let started;
  const readStarted = new Promise((resolve) => {
    started = resolve;
  });
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image006", kind: "ask" })] },
    readClipboardImage: () => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_image006", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    void harness.controller.attachReplyImage();
    return "text with unfinished image";
  };

  const run = harness.controller.open();
  await readStarted;
  await Promise.race([
    run,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("endReplyImageCapture waited for the clipboard")), 100),
    ),
  ]);

  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.toasts.at(-1).message, /still running when the reply closed/);
  assert.match(harness.toasts.at(-1).message, /Nothing was sent/);

  release(attachedImage());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!harness.toasts.some((toast) => /Image attached/.test(toast.message)));
});

test("clipboard result arriving after close is stale and never attached", async () => {
  let release;
  let started;
  const readStarted = new Promise((resolve) => {
    started = resolve;
  });
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image007", kind: "ask" })] },
    readClipboardImage: () => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_image007", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    void harness.controller.attachReplyImage();
    return undefined;
  };

  const run = harness.controller.open();
  await readStarted;
  await run;

  assert.equal(harness.callsOf("reply").length, 0);
  release(attachedImage());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!harness.toasts.some((toast) => /Image attached/.test(toast.message)));
});

test("reply image action is inert outside an open reply", async () => {
  const harness = makeHarness();
  assert.equal(harness.controller.replyImageActive(), false);
  assert.equal(await harness.controller.attachReplyImage(), false);
  assert.equal(harness.callsOf("reply").length, 0);
});

test("disposed TUI discards a captured image and does not send later", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image009", kind: "ask" })] },
    readClipboardImage: async () => attachedImage(),
  });
  harness.dialog.selectResponses.push("inbox", "req_image009", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    harness.controller.dispose();
    return "text after dispose";
  };

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
});

test("session switch while reply is open discards the image and sends nothing", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image010", kind: "ask" })] },
    readClipboardImage: async () => attachedImage(),
  });
  harness.dialog.selectResponses.push("inbox", "req_image010", "reply");
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    await harness.controller.attachReplyImage();
    harness.setActiveSession("ses_other");
    return "text after switch";
  };

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.toasts.at(-1).message, /active session changed/);
  assert.match(harness.toasts.at(-1).message, /Nothing was sent/);
});

test("empty reply without an image is rejected", async () => {
  const harness = makeHarness({
    pending: { outgoing: [], incoming: [receipt({ requestId: "req_image008", kind: "ask" })] },
  });
  harness.dialog.selectResponses.push("inbox", "req_image008", "reply");
  harness.dialog.promptResponses.push("   ");

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.dialog.alerts.at(-1).message, /required unless you attach one image/);
  assert.match(harness.dialog.alerts.at(-1).message, /Nothing was sent/);
});

test("staged image reply confirms the exact request, source, and recipient", async () => {
  const longSelf = `ses_${"a".repeat(60)}`;
  const longPeer = `ses_peer_${"b".repeat(50)}`;
  let reads = 0;
  const harness = makeHarness({
    activeSession: longSelf,
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage001", kind: "ask", from: longPeer, to: longSelf })],
      stagedImages: [
        stagedImage("req_stage001", {
          messageID: "msg_source0001",
          imageIndex: 2,
          mime: "image/jpeg",
          fileName: "diagram\n1.png",
          sourceText: "fix the \u001b[31m header",
        }),
        stagedImage("req_other999", { token: "tok_other" }),
      ],
    },
    readClipboardImage: async () => {
      reads += 1;
      return attachedImage();
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage001", "reply");
  harness.dialog.confirmResponses.push(true);
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    assert.equal(await harness.controller.attachReplyImage(), true);
    return "  see the image  ";
  };

  await harness.controller.open();

  const confirmation = harness.dialog.confirms[0];
  assert.equal(confirmation.title, "Reply with image");
  assert.ok(confirmation.message.includes(`Recipient: ${longPeer}`));
  assert.ok(!confirmation.message.includes(`Recipient: ${longSelf}`));
  assert.ok(confirmation.message.includes("Original request: req_stage001"));
  assert.match(confirmation.message, /attachment 2 of message msg_source0001 \(image\/jpeg\)/);
  assert.ok(confirmation.message.includes("Image label: diagram 1.png"));
  assert.ok(confirmation.message.includes("Prompt excerpt: fix the [31m header"));
  assert.ok(!confirmation.message.includes("\u001b"));
  assert.doesNotMatch(confirmation.message, /msg_original0001/);
  assert.equal(confirmation.label.confirm, "Attach image");
  assert.equal(confirmation.label.cancel, "Skip staged image");

  assert.equal(reads, 0);
  assert.ok(
    harness.toasts.some((toast) => /uses the image from the request/.test(toast.message)),
  );
  assert.match(harness.dialog.prompts[0].description, /Clipboard attach is off/);
  assert.doesNotMatch(harness.dialog.prompts[0].description, /Alt\+V/);

  const reply = harness.callsOf("reply")[0][1];
  assert.deepEqual(reply, {
    sessionID: longSelf,
    replyTo: "req_stage001",
    text: "see the image",
    stagedImageToken: "tok_req_stage001",
  });
  assert.ok(!Object.hasOwn(reply, "image"));
  assert.match(harness.toasts.at(-1).message, /Reply queued as a message/);
});

test("staged image reply can send the image without text", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage002", kind: "ask" })],
      stagedImages: [stagedImage("req_stage002")],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage002", "reply");
  harness.dialog.confirmResponses.push(true);
  harness.dialog.promptResponses.push("");

  await harness.controller.open();

  assert.equal(
    harness.dialog.confirms[0].message.includes("Image label: only image in your current prompt"),
    true,
  );
  assert.deepEqual(harness.callsOf("reply")[0][1], {
    sessionID: SELF,
    replyTo: "req_stage002",
    text: "",
    stagedImageToken: "tok_req_stage002",
  });
});

test("declining the staged image keeps a normal reply without it", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage003", kind: "ask" })],
      stagedImages: [stagedImage("req_stage003")],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage003", "reply");
  harness.dialog.confirmResponses.push(false);
  harness.dialog.promptResponses.push("just text");

  await harness.controller.open();

  assert.equal(harness.dialog.confirms.length, 1);
  assert.match(harness.dialog.prompts[0].description, /Alt\+V/);
  const reply = harness.callsOf("reply")[0][1];
  assert.deepEqual(reply, {
    sessionID: SELF,
    replyTo: "req_stage003",
    text: "just text",
  });
  assert.ok(!Object.hasOwn(reply, "stagedImageToken"));
});

test("dismissing the staged image confirmation sends nothing", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage004", kind: "ask" })],
      stagedImages: [stagedImage("req_stage004")],
    },
  });
  harness.dialog.confirm = async (input) => {
    harness.dialog.confirms.push(input);
    return undefined;
  };
  harness.dialog.selectResponses.push("inbox", "req_stage004", "reply");

  await harness.controller.open();

  assert.equal(harness.dialog.prompts.length, 0);
  assert.equal(harness.callsOf("reply").length, 0);
});

function deferredConfirm(harness) {
  let resolveConfirm;
  let startedConfirm;
  const started = new Promise((resolve) => {
    startedConfirm = resolve;
  });
  harness.dialog.confirm = (input) => {
    harness.dialog.confirms.push(input);
    startedConfirm();
    return new Promise((resolve) => {
      resolveConfirm = resolve;
    });
  };
  return { started, resolve: (value) => resolveConfirm(value) };
}

test("disposal while the staged image confirmation is pending sends nothing", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage009", kind: "ask" })],
      stagedImages: [stagedImage("req_stage009")],
    },
  });
  const confirm = deferredConfirm(harness);
  harness.dialog.selectResponses.push("inbox", "req_stage009", "reply");

  const run = harness.controller.open();
  await confirm.started;
  harness.controller.dispose();
  confirm.resolve(true);
  await run;

  assert.equal(harness.dialog.prompts.length, 0);
  assert.equal(harness.callsOf("reply").length, 0);
});

test("a skipped staged image confirmation after disposal starts no reply", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage011", kind: "ask" })],
      stagedImages: [stagedImage("req_stage011")],
    },
  });
  const confirm = deferredConfirm(harness);
  harness.dialog.selectResponses.push("inbox", "req_stage011", "reply");

  const run = harness.controller.open();
  await confirm.started;
  harness.controller.dispose();
  confirm.resolve(false);
  await run;

  assert.equal(harness.dialog.prompts.length, 0);
  assert.equal(harness.callsOf("reply").length, 0);
});

test("session switch while the staged image confirmation is pending sends nothing", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage010", kind: "ask" })],
      stagedImages: [stagedImage("req_stage010")],
    },
  });
  const confirm = deferredConfirm(harness);
  harness.dialog.selectResponses.push("inbox", "req_stage010", "reply");

  const run = harness.controller.open();
  await confirm.started;
  harness.setActiveSession("ses_other");
  confirm.resolve(true);
  await run;

  assert.equal(harness.dialog.prompts.length, 0);
  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.toasts.at(-1).message, /active session changed/);
});

test("disposal after capture teardown blocks the fallback reply", async () => {
  let disposeOnNextCheck = false;
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage012", kind: "ask" })],
      stagedImages: [stagedImage("req_stage012")],
    },
    // The final session check runs after the capture teardown snapshot.
    activeSession: () => {
      if (disposeOnNextCheck) harness.controller.dispose();
      return SELF;
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage012", "reply");
  harness.dialog.confirmResponses.push(false);
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    disposeOnNextCheck = true;
    return "text after teardown";
  };

  await harness.controller.open();

  assert.equal(harness.dialog.prompts.length, 1);
  assert.equal(harness.callsOf("reply").length, 0);
});

test("session switch while a staged image reply is open sends nothing", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage005", kind: "ask" })],
      stagedImages: [stagedImage("req_stage005")],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage005", "reply");
  harness.dialog.confirmResponses.push(true);
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    harness.setActiveSession("ses_other");
    return "text after switch";
  };

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.toasts.at(-1).message, /active session changed/);
  assert.match(harness.toasts.at(-1).message, /Nothing was sent/);
});

test("stale staged token fails the reply instead of falling back to text", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage006", kind: "ask" })],
      stagedImages: [stagedImage("req_stage006")],
    },
    failReply: new Error("staged image token expired"),
  });
  harness.dialog.selectResponses.push("inbox", "req_stage006", "reply");
  harness.dialog.confirmResponses.push(true);
  harness.dialog.promptResponses.push("text with a stale image");

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 1);
  assert.equal(harness.callsOf("reply")[0][1].stagedImageToken, "tok_req_stage006");
  assert.equal(harness.toasts.at(-1).variant, "error");
  assert.match(harness.toasts.at(-1).message, /staged image token expired/);
});

test("more than one staged image for a request sends nothing", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage007", kind: "ask" })],
      stagedImages: [
        stagedImage("req_stage007", { token: "tok_first" }),
        stagedImage("req_stage007", { token: "tok_second" }),
      ],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage007", "reply");

  await harness.controller.open();

  assert.equal(harness.dialog.confirms.length, 0);
  assert.equal(harness.dialog.prompts.length, 0);
  assert.equal(harness.callsOf("reply").length, 0);
  assert.match(harness.dialog.alerts.at(-1).message, /more than one image is staged/i);
});

test("disposed TUI sends no staged image reply", async () => {
  const harness = makeHarness({
    pending: {
      outgoing: [],
      incoming: [receipt({ requestId: "req_stage008", kind: "ask" })],
      stagedImages: [stagedImage("req_stage008")],
    },
  });
  harness.dialog.selectResponses.push("inbox", "req_stage008", "reply");
  harness.dialog.confirmResponses.push(true);
  harness.dialog.prompt = async (input) => {
    harness.dialog.prompts.push(input);
    harness.controller.dispose();
    return "text after dispose";
  };

  await harness.controller.open();

  assert.equal(harness.callsOf("reply").length, 0);
});

test("reply to an ask with a queued image says where the image is", async () => {
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    askImpl: async () => ({
      requestId: "req_imageask",
      status: "replied",
      reply: { text: "", attachments: [], imageQueued: true },
      receipt: receipt({ requestId: "req_imageask", kind: "ask", state: "replied" }),
    }),
  });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");

  await harness.controller.open();

  const message = harness.dialog.alerts.at(-1).message;
  assert.match(message, /image reply is queued in this session/);
  assert.match(message, /not included in this dialog/);
  assert.ok(!message.includes("base64"));
});

test("clipboard reader returns one validated data URL and disposes the host", async () => {
  let disposed = false;
  let maxReadBytes;
  const result = await readClipboardImage({
    loadCore: async () => ({
      createHostClipboard(options) {
        maxReadBytes = options?.maxReadBytes;
        return {
          async read(options) {
            assert.deepEqual(options.preferredTypes, [
              "image/png",
              "image/jpeg",
              "image/gif",
              "image/webp",
            ]);
            return {
              status: "read",
              representation: {
                mimeType: "image/png",
                bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
              },
            };
          },
          async dispose() {
            disposed = true;
          },
        };
      },
    }),
  });

  assert.equal(maxReadBytes, MAX_REPLY_IMAGE_BYTES);
  assert.equal(result.status, "attached");
  assert.deepEqual(result.image, {
    dataUrl: "data:image/png;base64,iVBORw==",
    mime: "image/png",
    bytes: 4,
  });
  assert.equal(disposed, true);
});

test("clipboard reader rejects unsupported types and oversized images", async () => {
  const unsupported = await readClipboardImage({
    loadCore: async () => ({
      createHostClipboard() {
        return {
          async read() {
            return {
              status: "read",
              representation: {
                mimeType: "image/svg+xml",
                bytes: Uint8Array.from([1]),
              },
            };
          },
          async dispose() {},
        };
      },
    }),
  });
  assert.equal(unsupported.status, "unsupported");
  assert.match(unsupported.message, /PNG, JPEG, GIF, or WebP/);

  const oversized = await readClipboardImage({
    maxBytes: 3,
    loadCore: async () => ({
      createHostClipboard() {
        return {
          async read() {
            return {
              status: "read",
              representation: {
                mimeType: "image/png",
                bytes: Uint8Array.from([1, 2, 3, 4]),
              },
            };
          },
          async dispose() {},
        };
      },
    }),
  });
  assert.equal(oversized.status, "limit-exceeded");
  assert.match(oversized.message, /reply limit/);

  const failed = await readClipboardImage({
    loadCore: async () => ({
      createHostClipboard() {
        return {
          async read() {
            return { status: "failed", error: new Error("native clipboard unavailable") };
          },
          async dispose() {},
        };
      },
    }),
  });
  assert.equal(failed.status, "failed");
  assert.match(failed.message, /Clipboard image read failed/);
});

test("clipboard reader reports unavailable host modules without throwing", async () => {
  const missing = await readClipboardImage({
    loadCore: async () => {
      throw new Error("module not found");
    },
  });
  assert.equal(missing.status, "unavailable");
  assert.match(missing.message, /Send the reply as text/);

  const noFactory = await readClipboardImage({
    loadCore: async () => ({}),
  });
  assert.equal(noFactory.status, "unavailable");
});

test("empty inbox does not open a request picker", async () => {
  const harness = makeHarness();
  harness.dialog.selectResponses.push("inbox");
  await harness.controller.open();
  assert.equal(harness.dialog.selects.length, 1);
  assert.match(harness.toasts.at(-1).message, /No incoming requests/);
});

test("handover sends only the typed summary and optional task", async () => {
  const harness = makeHarness({ sessions: [rosterEntry(PEER)] });
  harness.dialog.selectResponses.push("handover", PEER);
  harness.dialog.promptResponses.push("summary text", "");
  harness.dialog.confirmResponses.push(true);
  await harness.controller.open();

  assert.match(harness.dialog.confirms.at(-1).message, /No transcript is read/);
  const handover = harness.callsOf("handover")[0][1];
  assert.deepEqual(handover, {
    sessionID: SELF,
    target: PEER,
    summary: "summary text",
  });
  assert.ok(!Object.hasOwn(handover, "task"));
  assert.match(harness.toasts.at(-1).message, /Queued handover/);
});

test("cancelled handover confirmation sends nothing", async () => {
  const harness = makeHarness({ sessions: [rosterEntry(PEER)] });
  harness.dialog.selectResponses.push("handover", PEER);
  harness.dialog.promptResponses.push("summary text", "");
  harness.dialog.confirmResponses.push(false);
  await harness.controller.open();
  assert.equal(harness.callsOf("handover").length, 0);
  assert.match(harness.toasts.at(-1).message, /Handover cancelled/);
});

test("outgoing receipts show the state limits", async () => {
  const harness = makeHarness({
    pending: { incoming: [], outgoing: [receipt({ requestId: "req_out00001", state: "acknowledged" })] },
  });
  harness.dialog.selectResponses.push("receipts");
  await harness.controller.open();
  const message = harness.dialog.alerts.at(-1).message;
  assert.match(message, /state=acknowledged/);
  assert.match(message, /do not prove the peer processed the request/);
});

test("overlong text is rejected before any send", async () => {
  const harness = makeHarness({ sessions: [rosterEntry(PEER)] });
  harness.dialog.selectResponses.push("message", PEER);
  harness.dialog.promptResponses.push("x".repeat(MAX_TEXT_CHARS + 1));
  await harness.controller.open();
  assert.equal(harness.callsOf("send").length, 0);
  assert.match(harness.dialog.alerts.at(-1).message, /too long/);
  assert.match(harness.dialog.alerts.at(-1).message, /Nothing was sent/);
});

test("a second open while a picker is active does not stack dialogs", async () => {
  const harness = makeHarness();
  let release;
  harness.dialog.select = (input) => {
    harness.dialog.selects.push(input);
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const first = harness.controller.open();
  const second = harness.controller.open();
  assert.equal(harness.dialog.selects.length, 1);
  release(undefined);
  await Promise.all([first, second]);
});

test("dispose aborts a waiting ask and suppresses later toasts", async () => {
  let started;
  const askStarted = new Promise((resolve) => {
    started = resolve;
  });
  const harness = makeHarness({
    sessions: [rosterEntry(PEER)],
    askImpl: (_input, callOptions) => {
      started();
      return new Promise((_resolve, reject) => {
        callOptions.signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    },
  });
  harness.dialog.selectResponses.push("ask", PEER);
  harness.dialog.promptResponses.push("question");
  const run = harness.controller.open();
  await askStarted;
  const before = harness.toasts.length;
  harness.controller.dispose();
  await run;
  assert.equal(harness.toasts.length, before);
  assert.equal(harness.controller.stopWaiting(), false);
});

test("resolveAskTimeout bounds configuration", () => {
  assert.equal(resolveAskTimeout(undefined), DEFAULT_ASK_TIMEOUT_MS);
  assert.equal(resolveAskTimeout(5000), 5000);
  assert.equal(resolveAskTimeout(MAX_ASK_TIMEOUT_MS), MAX_ASK_TIMEOUT_MS);
  assert.equal(resolveAskTimeout(0), DEFAULT_ASK_TIMEOUT_MS);
  assert.equal(resolveAskTimeout(MAX_ASK_TIMEOUT_MS + 1), DEFAULT_ASK_TIMEOUT_MS);
  assert.equal(resolveAskTimeout(1.5), DEFAULT_ASK_TIMEOUT_MS);
  assert.equal(resolveAskTimeout("1000"), DEFAULT_ASK_TIMEOUT_MS);
});

test("untrusted peer text drops control and bidi characters", () => {
  const cleaned = sanitizePeerText("Peer\u0000\n\u001b[31mred\u202e");
  assert.equal(cleaned, "Peer [31mred");
  assert.equal(sanitizePeerText("abcdef", 4), "abc…");
  assert.equal(sanitizePeerText("   "), "(untitled)");
  assert.equal(peerTitle(rosterEntry(PEER, { title: undefined })), "(untitled session)");
});

test("errors reduce to one safe display line", () => {
  assert.equal(describeError(new Error("boom\nnext")), "boom next");
  assert.equal(describeError({ type: "rpc.internal", message: "rpc unavailable" }), "rpc unavailable");
  assert.equal(describeError({ data: { message: "nested failure" } }), "nested failure");
  assert.equal(describeError(undefined), "Unknown error.");
  assert.equal(describeError("bad\u001b[2J"), "bad [2J");
  assert.match(receiptLine(receipt({ state: "cancel-requested" })), /state=cancel-requested/);
});

test("active session comes from route, then panel, then active tab", () => {
  const source = (route, panel, tabs) => ({
    route: () => route,
    panel: () => panel,
    tabs: () => tabs,
  });

  assert.equal(
    resolveActiveSession(source({ type: "session", sessionID: "ses_route" }, { sessionID: "ses_panel" }, [])),
    "ses_route",
  );
  assert.equal(
    resolveActiveSession(source({ type: "home" }, { sessionID: "ses_panel" }, [])),
    "ses_panel",
  );
  assert.equal(
    resolveActiveSession(
      source({ type: "home" }, undefined, [
        { sessionID: "ses_a", active: false },
        { sessionID: "ses_b", active: true },
      ]),
    ),
    "ses_b",
  );
  assert.equal(resolveActiveSession(source({ type: "home" }, undefined, [])), undefined);
  assert.equal(
    resolveActiveSession(source({ type: "session", sessionID: "  " }, undefined, [])),
    undefined,
  );
});

test("presence snapshot is authoritative with tabs and falls back to the route without them", () => {
  const source = (enabled, active, tabs) => ({
    tabsEnabled: () => enabled,
    tabs: () => tabs,
    activeSession: () => active,
  });

  // Tabs enabled: the snapshot is authoritative even when the displayed route differs.
  assert.deepEqual(
    presenceSnapshot(
      source(
        true,
        "ses_route",
        [
          { sessionID: " ses_b " },
          { sessionID: "ses_a" },
          { sessionID: "ses_b" },
          { sessionID: "   " },
        ],
      ),
    ),
    { sessionIDs: ["ses_b", "ses_a"] },
  );

  // Tabs enabled and empty: an empty snapshot wins; the route is not synthesized.
  const enabledEmpty = presenceSnapshot({
    tabsEnabled: () => true,
    tabs: () => [],
    activeSession: () => {
      throw new Error("route must not be read when tabs are enabled");
    },
  });
  assert.deepEqual(enabledEmpty, { sessionIDs: [] });

  assert.deepEqual(
    presenceSnapshot(
      source(true, "ses_route", [{ sessionID: "ses_a" }, { sessionID: "ses_b" }, { sessionID: "ses_c" }]),
      2,
    ),
    { sessionIDs: ["ses_a", "ses_b"] },
  );

  // Tabs disabled: the current route is the fallback and tabs are never read.
  const noTabs = presenceSnapshot({
    tabsEnabled: () => false,
    tabs: () => {
      throw new Error("tabs must not be read when disabled");
    },
    activeSession: () => "ses_route",
  });
  assert.deepEqual(noTabs, { sessionID: "ses_route" });
  assert.deepEqual(presenceSnapshot(source(false, undefined, [])), {});
});

test("presence publisher replaces tabs, heartbeats, and unregisters on dispose", async () => {
  const calls = [];
  const requests = [];
  const rpc = {
    async register(input, request) {
      calls.push(["register", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
    },
    async heartbeat(input, request) {
      calls.push(["heartbeat", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
    },
    async unregister(input, request) {
      calls.push(["unregister", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: null };
    },
  };
  let now = 1000;
  let tabs = [{ sessionID: "ses_a" }];
  const publisher = createPresencePublisher({
    rpc,
    source: {
      tabsEnabled: () => true,
      tabs: () => tabs,
      activeSession: () => "ses_route",
    },
    instanceID: "tui-test",
    intervalMs: 60_000,
    heartbeatMs: 1000,
    now: () => now,
  });

  publisher.start();
  await publisher.publish();
  assert.deepEqual(calls, [
    ["register", { instanceID: "tui-test", revision: 1, sessionIDs: ["ses_a"] }],
  ]);

  await publisher.publish();
  assert.equal(calls.length, 1, "unchanged snapshot before the heartbeat is not resent");

  tabs = [{ sessionID: "ses_a" }, { sessionID: "ses_b" }];
  await publisher.publish();
  assert.deepEqual(calls.at(-1), [
    "register",
    { instanceID: "tui-test", revision: 2, sessionIDs: ["ses_a", "ses_b"] },
  ]);

  now += 1000;
  await publisher.publish();
  assert.deepEqual(calls.at(-1), [
    "heartbeat",
    { instanceID: "tui-test", revision: 3, sessionIDs: ["ses_a", "ses_b"] },
  ]);

  tabs = [];
  await publisher.publish();
  assert.deepEqual(calls.at(-1), [
    "register",
    { instanceID: "tui-test", revision: 4, sessionIDs: [] },
  ]);

  await publisher.dispose();
  assert.deepEqual(calls.at(-1), ["unregister", { instanceID: "tui-test", revision: 5 }]);
  assert.ok(requests.every((request) => request.signal instanceof AbortSignal));
  await publisher.dispose();
  assert.equal(calls.filter(([name]) => name === "unregister").length, 1);
});

test("presence publisher tolerates a throwing tab snapshot and retries", async () => {
  const calls = [];
  let broken = true;
  const publisher = createPresencePublisher({
    rpc: {
      async register(input) {
        calls.push(["register", input]);
        return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
      },
      async heartbeat(input) {
        calls.push(["heartbeat", input]);
        return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
      },
      async unregister(input) {
        calls.push(["unregister", input]);
        return { instanceID: input.instanceID, sessionID: null };
      },
    },
    source: {
      tabsEnabled: () => {
        if (broken) throw new Error("native tabs accessor unavailable");
        return false;
      },
      tabs: () => [],
      activeSession: () => SELF,
    },
    instanceID: "tui-broken",
    intervalMs: 60_000,
    heartbeatMs: 1000,
    now: () => 1000,
  });

  await publisher.publish();
  assert.equal(calls.length, 0);

  broken = false;
  await publisher.publish();
  assert.deepEqual(calls, [
    ["register", { instanceID: "tui-broken", revision: 1, sessionID: SELF }],
  ]);
  await publisher.dispose();
});

test("TUI registers one reply-image shortcut with no palette or slash entry", async () => {
  let layer;
  const rpc = {
    async register(input) {
      return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
    },
    async unregister() {
      return { instanceID: "tui", sessionID: null };
    },
  };
  const dispose = tuiPlugin.setup({
    options: {},
    client: { rpc: () => rpc },
    ui: {
      router: { current: () => ({ type: "session", sessionID: SELF }) },
      panel: { current: () => undefined },
      tabs: { enabled: () => false, list: () => [] },
      format: { path: (value) => value },
      dialog: {},
      toast: { show() {} },
    },
    keymap: {
      layer(factory) {
        layer = factory;
      },
    },
  });

  assert.equal(typeof layer, "function");
  const spec = layer();
  const command = spec.commands.find((entry) => entry.id === "session-comms.reply-image");
  assert.ok(command);
  assert.equal(command.bind, "alt+v");
  assert.equal(command.palette, undefined);
  assert.equal(command.slash, undefined);
  assert.ok(spec.bindings.includes("session-comms.reply-image"));
  assert.equal(command.run(), false);
  await dispose();
});

test("TUI setup publishes a presence lease and unregisters on dispose", async () => {
  const calls = [];
  const requests = [];
  const rpc = {
    async register(input, request) {
      calls.push(["register", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
    },
    async heartbeat(input, request) {
      calls.push(["heartbeat", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: input.sessionID ?? null };
    },
    async unregister(input, request) {
      calls.push(["unregister", input]);
      requests.push(request);
      return { instanceID: input.instanceID, sessionID: null };
    },
  };
  const dispose = tuiPlugin.setup({
    options: {},
    client: { rpc: () => rpc },
    ui: {
      router: { current: () => ({ type: "session", sessionID: SELF }) },
      panel: { current: () => undefined },
      tabs: { enabled: () => false, list: () => [] },
      format: { path: (value) => value },
      dialog: {},
      toast: { show() {} },
    },
    keymap: { layer() {} },
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], "register");
  assert.match(calls[0][1].instanceID, /^tui-/);
  assert.deepEqual(
    { revision: calls[0][1].revision, sessionID: calls[0][1].sessionID, sessionIDs: calls[0][1].sessionIDs },
    { revision: 1, sessionID: SELF, sessionIDs: undefined },
  );

  await dispose();
  assert.deepEqual(calls.at(-1), [
    "unregister",
    { instanceID: calls[0][1].instanceID, revision: 2 },
  ]);
  assert.ok(requests.every((request) => request.signal instanceof AbortSignal));
});
