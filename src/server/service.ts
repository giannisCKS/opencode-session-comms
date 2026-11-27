import {
  DEFAULT_ASK_TIMEOUT_MS,
  MAX_ACTIVITY_CHARS,
  MAX_ASK_TIMEOUT_MS,
  MAX_PRESENCE_INSTANCES,
  MAX_PRESENCE_SESSIONS,
  MAX_RETAINED_REQUESTS,
  MAX_SUMMARY_CHARS,
  MAX_TASK_CHARS,
  PRESENCE_LEASE_MS,
  type Attachment,
  type PresenceOutput,
  type Receipt,
  type RequestKind,
} from "../rpc.js";
import {
  ACTIVITY_SESSION_ID,
  ACTIVITY_VERSION,
  ALIAS_PATTERN,
  FULL_SESSION_ID,
  INSTANCE_ID,
  JOURNAL_KEY_PREFIX,
  MAX_PAGES,
  PAGE_LIMIT,
  type PendingAction,
} from "./constants.js";
import { activityKey, loadActivities, parseActivity, pruneActivities } from "./activity.js";
import { formatEnvelope } from "./format.js";
import { journalKey, journalOf, parseJournal, recover } from "./journal.js";
import type {
  Activity,
  AskResult,
  Context,
  EnvelopeKind,
  Origin,
  PeerEnvelope,
  RequestRecord,
  SessionSummary,
  Waiter,
} from "./model.js";
import {
  connectedSessionIDs,
  isSessionConnected,
  purgePresence,
  readPresence,
  removePresence,
  writePresence,
} from "./presence.js";
import {
  currentSession,
  listSessions,
  loadAliases,
  readAliasRecord,
  removeAliasRecord,
  resolveSession,
  senderOf,
  senderSession,
  writeAliasRecord,
} from "./sessions.js";
import type { CoordinationState } from "./state.js";
import { SessionCommsError, boundedText, messageOf, newID, preview, quote, requiredText } from "./util.js";

type Admission = {
  request: RequestRecord;
  envelope: PeerEnvelope;
  kind: RequestKind;
  targetID: string;
  senderID: string;
  label: string;
  requireConnected?: boolean;
  onRetained?: () => void;
  onFailure?: () => void;
};

type Delivery = {
  action: "reply" | "acknowledge" | "cancel";
  envelope: PeerEnvelope;
  kind: EnvelopeKind;
  recipientID: string;
  senderID: string;
  intent: string;
  subject: string;
};

/**
 * A present snapshot, including an empty one, is authoritative over the legacy
 * route. Absent means the payload is a legacy single-session registration.
 * Presence is advisory: malformed or duplicate tab entries are filtered, and
 * existence is not rechecked for each open tab on every heartbeat.
 */
function snapshotSessionIDs(values: readonly string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const sessionIDs: string[] = [];
  for (const value of values) {
    if (!FULL_SESSION_ID.test(value)) continue;
    if (!sessionIDs.includes(value)) sessionIDs.push(value);
    if (sessionIDs.length >= MAX_PRESENCE_SESSIONS) break;
  }
  return sessionIDs;
}

function requireRevision(revision: number | undefined): void {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) {
    throw new SessionCommsError("revision must be a non-negative integer.");
  }
}

/**
 * Local coordination state for one plugin instance. Pending asks live only in memory.
 * Retained request records are bounded and pruned oldest-first once they are not awaited.
 */
export class SessionCommsService {
  private readonly ctx: Context;
  private readonly coordination: CoordinationState;
  private readonly token = Symbol("opencode-session-comms-service");
  private emitChanged: ((receipt: Receipt) => Promise<void>) | undefined;
  private disposed = false;
  private readonly ownedPresence = new Set<string>();
  private hydration: Promise<void> | undefined;

  private get requests(): Map<string, RequestRecord> {
    return this.coordination.requests;
  }

  private get waiters(): Map<string, Waiter> {
    return this.coordination.waiters;
  }

  constructor(ctx: Context, coordination: CoordinationState) {
    this.ctx = ctx;
    this.coordination = coordination;
  }

  /** Loads durable request state once per instance. Never restores waiters or timers. */
  init(): Promise<void> {
    return (this.hydration ??= this.hydrate());
  }

  private async hydrate(): Promise<void> {
    await this.coordination.withJournalMutex(async () => {
      const records: ReturnType<typeof recover>[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await this.ctx.storage.scan({
          prefix: JOURNAL_KEY_PREFIX,
          limit: PAGE_LIMIT,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        for (const entry of result.entries) {
          const record = parseJournal(entry.key, entry.value);
          if (record) records.push(recover(record));
        }
        const next = result.next;
        if (!next || next === cursor) break;
        cursor = next;
      }
      records.sort((left, right) => left.createdAt - right.createdAt);
      for (const request of records) {
        if (this.requests.has(request.id)) continue;
        this.requests.set(request.id, request);
        if (request.uncertain !== undefined) {
          try {
            await this.ctx.storage.set(journalKey(request.id), journalOf(request) as never);
          } catch {
            // The in-memory record stays uncertain; the durable intent stays unconverted.
          }
        }
      }
      await this.pruneLocked();
    });
  }

  private async write(request: RequestRecord): Promise<void> {
    const record = journalOf(request);
    await this.coordination.withJournalMutex(() =>
      this.ctx.storage.set(journalKey(request.id), record as Parameters<Context["storage"]["set"]>[1]),
    );
  }

  private async tryWrite(request: RequestRecord): Promise<void> {
    try {
      await this.write(request);
    } catch {
      // The caller is already reporting an unconfirmed or failed action.
    }
  }

  /** Durable intent must exist before a queue call, or the action does not start. */
  private async intent(request: RequestRecord, action: PendingAction, label: string): Promise<void> {
    request.pending = action;
    request.uncertain = undefined;
    try {
      await this.write(request);
    } catch (error) {
      request.pending = undefined;
      throw new SessionCommsError(
        `${label} was not sent because its durable journal entry could not be written: ${messageOf(error)}`,
      );
    }
  }

  /** Confirms a completed transition. A storage failure cannot be reported as durable success. */
  private async confirm(request: RequestRecord, label: string): Promise<void> {
    request.pending = undefined;
    request.uncertain = undefined;
    try {
      await this.write(request);
    } catch (error) {
      request.failure = `Durable receipt could not be recorded: ${messageOf(error)}`;
      await this.emit(request);
      throw new SessionCommsError(
        `${label} completed but its durable receipt could not be recorded: ${messageOf(error)}. Do not resend blindly.`,
      );
    }
  }

  setEmitter(emit: (receipt: Receipt) => Promise<void>): void {
    this.emitChanged = emit;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.emitChanged = undefined;
    for (const [requestID, waiter] of this.waiters) {
      if (waiter.owner !== this.token) continue;
      const request = this.requests.get(requestID);
      if (request) {
        this.settle(requestID, { status: "aborted", request });
      } else {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
        waiter.settled = true;
        this.waiters.delete(requestID);
      }
    }
    for (const [requestID, request] of this.requests) {
      if (request.owner === this.token) this.requests.delete(requestID);
    }
    const owned = [...this.ownedPresence];
    this.ownedPresence.clear();
    if (owned.length === 0) return;
    try {
      const now = this.coordination.presenceNow();
      for (const instanceID of owned) await removePresence(this.ctx, instanceID, undefined, now);
    } catch {
      // The 45-second lease bounds a lease left by an unconfirmed cleanup write.
    }
  }

  receiptOf(request: RequestRecord): Receipt {
    return {
      requestId: request.id,
      kind: request.kind,
      from: request.from,
      to: request.to,
      state: request.state,
      createdAt: request.createdAt,
      ...(request.admissionID === undefined ? {} : { admissionID: request.admissionID }),
      ...(request.acknowledgedAt === undefined ? {} : { acknowledgedAt: request.acknowledgedAt }),
      ...(request.repliedAt === undefined ? {} : { repliedAt: request.repliedAt }),
      ...(request.cancelRequestedAt === undefined
        ? {}
        : { cancelRequestedAt: request.cancelRequestedAt }),
      ...(request.replyPreview === undefined ? {} : { replyPreview: request.replyPreview }),
      ...(request.failure === undefined ? {} : { failure: request.failure }),
    };
  }

  receiptsFor(sessionID: string): Receipt[] {
    return [...this.requests.values()]
      .filter((request) => request.from === sessionID || request.to === sessionID)
      .map((request) => this.receiptOf(request));
  }

  async pending(sessionID: string): Promise<{ outgoing: Receipt[]; incoming: Receipt[] }> {
    await this.init();
    return {
      outgoing: [...this.requests.values()]
        .filter((request) => request.from === sessionID)
        .map((request) => this.receiptOf(request)),
      incoming: [...this.requests.values()]
        .filter((request) => request.to === sessionID)
        .map((request) => this.receiptOf(request)),
    };
  }

  /**
   * Asks for this session that still await an answer, including one whose queue
   * admission is in flight with its pre-bound message ID. Used only to scope
   * reply guidance alongside context-event metadata; never as authorization or
   * as a source of peer text.
   */
  openAsks(sessionID: string): RequestRecord[] {
    return [...this.requests.values()].filter(
      (request) =>
        request.kind === "ask" &&
        request.to === sessionID &&
        request.messageID !== undefined &&
        request.replyInFlight !== true &&
        (request.pending === undefined || request.pending === "admission") &&
        request.uncertain === undefined &&
        request.state !== "replied" &&
        request.state !== "cancel-requested" &&
        request.state !== "failed" &&
        request.state !== "uncertain",
    );
  }

  async list(
    directory: string | undefined,
    archived: boolean | undefined,
    connectedOnly = false,
  ): Promise<SessionSummary[]> {
    const sessions = await listSessions(this.ctx, {
      ...(directory ? { directory } : {}),
      ...(archived === undefined ? {} : { archived }),
    });
    if (!connectedOnly) return sessions;
    const connected = await connectedSessionIDs(this.ctx, this.coordination.presenceNow());
    return sessions.filter((session) => connected.has(session.id));
  }

  activities(): Promise<Map<string, Activity>> {
    return loadActivities(this.ctx);
  }

  /** Explicit caller-owned activity. Absent or blank text clears it. No CAS: last update wins. */
  async setActivity(
    sessionID: string,
    text: string | undefined,
  ): Promise<{ activity: Activity | null; changed: boolean }> {
    if (!ACTIVITY_SESSION_ID.test(sessionID)) {
      throw new SessionCommsError("Current session ID cannot store activity.");
    }
    const key = activityKey(sessionID);
    const existing = parseActivity(key, await this.ctx.storage.get(key));
    const next = text?.trim() ?? "";
    if (!next) {
      if (!existing) return { activity: null, changed: false };
      await this.ctx.storage.remove(key);
      return { activity: null, changed: true };
    }
    if (next.length > MAX_ACTIVITY_CHARS) {
      throw new SessionCommsError(`Activity must not exceed ${MAX_ACTIVITY_CHARS} characters.`);
    }
    if (existing?.text === next) return { activity: existing, changed: false };
    if (!existing) await pruneActivities(this.ctx, sessionID);
    const activity: Activity = { sessionID, text: next, updatedAt: Date.now() };
    await this.ctx.storage.set(key, {
      version: ACTIVITY_VERSION,
      sessionID: activity.sessionID,
      text: activity.text,
      updatedAt: activity.updatedAt,
    } as Parameters<Context["storage"]["set"]>[1]);
    return { activity, changed: true };
  }

  /** Advisory only. A valid lease does not authenticate or authorize the session. */
  private async admitPresence(
    instanceID: string,
    sessionID: string | undefined,
    sessionIDs: readonly string[] | undefined,
    revision: number | undefined,
  ): Promise<PresenceOutput> {
    if (this.disposed) throw new SessionCommsError("Session Comms service is disposed; presence was not registered.");
    if (!INSTANCE_ID.test(instanceID)) {
      throw new SessionCommsError(
        "instanceID must be 1-64 non-space printable ASCII characters.",
      );
    }
    requireRevision(revision);
    const snapshot = snapshotSessionIDs(sessionIDs);
    let route: string | null = null;
    // A snapshot owns the connected set; the legacy route is validated only when absent.
    if (snapshot === undefined && sessionID !== undefined) {
      if (!FULL_SESSION_ID.test(sessionID)) {
        throw new SessionCommsError("sessionID must be a full session ID starting with ses_.");
      }
      try {
        await currentSession(this.ctx, sessionID);
      } catch {
        throw new SessionCommsError(`Session not found for presence: ${quote(sessionID)}.`);
      }
      if (this.disposed) {
        throw new SessionCommsError("Session Comms service is disposed; presence was not registered.");
      }
      route = sessionID;
    }
    const now = this.coordination.presenceNow();
    const expired: string[] = [];
    const leases = await readPresence(this.ctx, now, expired);
    if (this.disposed) {
      throw new SessionCommsError("Session Comms service is disposed; presence was not registered.");
    }
    // Expired or trimmed leases must not keep the local owner set growing.
    for (const ownedID of this.ownedPresence) {
      if (!leases.has(ownedID)) this.ownedPresence.delete(ownedID);
    }
    // Sequential capacity is preserved. The host has no compare-and-swap, so
    // concurrent admission can briefly exceed the limit by in-flight writes.
    if (!leases.has(instanceID) && leases.size >= MAX_PRESENCE_INSTANCES) {
      throw new SessionCommsError(
        `Presence registry is full (limit ${MAX_PRESENCE_INSTANCES}). Wait for an expired lease.`,
      );
    }
    for (const stale of expired) {
      if (stale === instanceID) continue;
      try {
        await purgePresence(this.ctx, stale, now);
      } catch {
        // Pruning is best effort; the stale key stays ignored by expiry.
      }
    }
    const written = await writePresence(
      this.ctx,
      instanceID,
      {
        sessionID: route,
        ...(snapshot === undefined ? {} : { sessionIDs: snapshot }),
        expiresAt: now + PRESENCE_LEASE_MS,
      },
      revision,
      now,
    );
    if (this.disposed) {
      if (written.applied) {
        try {
          await removePresence(this.ctx, instanceID, revision, now);
        } catch {
          // The lease still expires within the 45-second bound.
        }
      }
      throw new SessionCommsError("Session Comms service is disposed; presence was not registered.");
    }
    if (written.applied) this.ownedPresence.add(instanceID);
    return { instanceID, sessionID: written.sessionID };
  }

  registerPresence(
    instanceID: string,
    sessionID: string | undefined,
    sessionIDs?: readonly string[],
    revision?: number,
  ): Promise<PresenceOutput> {
    return this.admitPresence(instanceID, sessionID, sessionIDs, revision);
  }

  /** Heartbeat also registers, so a missing entry after a server reload recovers. */
  heartbeatPresence(
    instanceID: string,
    sessionID: string | undefined,
    sessionIDs?: readonly string[],
    revision?: number,
  ): Promise<PresenceOutput> {
    return this.admitPresence(instanceID, sessionID, sessionIDs, revision);
  }

  async unregisterPresence(instanceID: string, revision?: number): Promise<PresenceOutput> {
    if (!INSTANCE_ID.test(instanceID)) {
      throw new SessionCommsError(
        "instanceID must be 1-64 non-space printable ASCII characters.",
      );
    }
    requireRevision(revision);
    this.ownedPresence.delete(instanceID);
    await removePresence(this.ctx, instanceID, revision, this.coordination.presenceNow());
    return { instanceID, sessionID: null };
  }

  async status(sessionID: string, target: string | undefined): Promise<{
    session: SessionSummary;
    receipts: Receipt[];
  }> {
    await this.init();
    const session = target
      ? await resolveSession(this.ctx, target, {
          aliases: await loadAliases(this.ctx),
          allowArchived: true,
        })
      : await currentSession(this.ctx, sessionID);
    return { session, receipts: this.receiptsFor(sessionID) };
  }

  private retain(request: RequestRecord): void {
    request.owner = this.token;
    this.requests.set(request.id, request);
  }

  private async prune(): Promise<void> {
    if (this.requests.size <= MAX_RETAINED_REQUESTS) return;
    await this.coordination.withJournalMutex(() => this.pruneLocked());
  }

  /** Oldest-first retention. Durable entries are removed with their in-memory record. */
  private async pruneLocked(): Promise<void> {
    for (const [id, request] of this.requests) {
      if (this.requests.size <= MAX_RETAINED_REQUESTS) break;
      if (
        this.waiters.has(id) ||
        request.inFlight ||
        request.replyInFlight ||
        request.ackInFlight ||
        request.cancelInFlight ||
        request.pending !== undefined
      ) {
        continue;
      }
      this.requests.delete(id);
      try {
        await this.ctx.storage.remove(journalKey(id));
      } catch {
        // The bound still holds in memory; a stale durable key is recovered on the next start.
      }
    }
  }

  private async emit(request: RequestRecord): Promise<void> {
    if (!this.emitChanged) return;
    try {
      await this.emitChanged(this.receiptOf(request));
    } catch {
      // A picker event failure must not turn a completed protocol action into a false failure.
    }
  }

  private async assertPermission(
    sessionID: string,
    action: string,
    targetID: string,
    origin: Origin,
  ): Promise<void> {
    type AssertInput = Parameters<Context["permission"]["assert"]>[0];
    const assertInput: AssertInput = {
      sessionID: sessionID as AssertInput["sessionID"],
      action,
      resources: [targetID],
      save: [targetID],
      metadata: { action, ...(origin.via === undefined ? {} : { via: origin.via }) },
      ...(origin.agent ? { agent: origin.agent as AssertInput["agent"] } : {}),
      ...(origin.source ? { source: origin.source } : {}),
    };
    await this.ctx.permission.assert(assertInput);
  }

  private async resolveTarget(
    sessionID: string,
    target: string,
    directory: string | undefined,
    fullIDOnly = false,
  ): Promise<SessionSummary> {
    if (fullIDOnly && !FULL_SESSION_ID.test(target.trim())) {
      throw new SessionCommsError(
        `Agent send, ask, and handover require a full session ID from the connected roster. Received ${quote(target.trim())}. Titles, prefixes, and aliases are not accepted.`,
      );
    }
    const resolved = await resolveSession(this.ctx, target, {
      aliases: await loadAliases(this.ctx),
      ...(directory ? { directory } : {}),
    });
    if (resolved.id === sessionID) {
      throw new SessionCommsError("Cannot send a Session Comms message to the current session.");
    }
    return resolved;
  }

  /**
   * Checked after permission and again after the durable intent, immediately
   * before the queue call. A closed target fails as confirmed not sent.
   */
  private async requireConnected(targetID: string): Promise<void> {
    if (await isSessionConnected(this.ctx, this.coordination.presenceNow(), targetID)) return;
    throw new SessionCommsError(
      `Target session ${quote(targetID)} is not connected. Use a full session ID from the connected roster.`,
    );
  }

  private async queue(
    targetID: string,
    envelope: PeerEnvelope,
    kind: EnvelopeKind,
    requestID: string,
    senderID: string,
    messageID?: string,
  ): Promise<string | undefined> {
    const result = await this.ctx.session.prompt({
      sessionID: targetID,
      ...(messageID === undefined ? {} : { id: messageID }),
      text: formatEnvelope(envelope),
      delivery: "queue",
      metadata: {
        source: "opencode-session-comms",
        kind,
        requestID,
        senderSessionID: senderID,
      },
    });
    return typeof result?.id === "string" ? result.id : undefined;
  }

  private settle(requestID: string, result: AskResult): boolean {
    const waiter = this.waiters.get(requestID);
    if (!waiter || waiter.settled) return false;
    waiter.settled = true;
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    this.waiters.delete(requestID);
    waiter.resolve(result);
    return true;
  }

  private createWaiter(request: RequestRecord, signal: AbortSignal | undefined): Promise<AskResult> {
    if (signal?.aborted) {
      return Promise.resolve({ status: "aborted", request });
    }
    return new Promise<AskResult>((resolve) => {
      const waiter: Waiter = {
        requestID: request.id,
        settled: false,
        timer: undefined,
        resolve,
        owner: this.token,
        ...(signal ? { signal } : {}),
      };
      if (signal) {
        waiter.onAbort = () => {
          this.settle(request.id, { status: "aborted", request });
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.set(request.id, waiter);
    });
  }

  private armWaiter(requestID: string, timeoutMs: number): void {
    const waiter = this.waiters.get(requestID);
    if (!waiter || waiter.settled || waiter.timer !== undefined) return;
    const request = this.requests.get(requestID);
    if (!request) return;
    waiter.timer = setTimeout(() => {
      this.settle(requestID, { status: "timeout", request, timeoutMs });
    }, timeoutMs);
  }

  private markReplied(request: RequestRecord, text: string): void {
    request.state = "replied";
    request.repliedAt = Date.now();
    request.replyPreview = preview(text);
  }

  private newRequest(
    kind: RequestKind,
    from: string,
    to: string,
    text: string,
    attachments: Attachment[],
  ): RequestRecord {
    return {
      id: newID("req"),
      kind,
      from,
      to,
      text,
      attachments,
      createdAt: Date.now(),
      state: "admitted",
      ...(kind === "ask" ? { messageID: newID("msg") } : {}),
      inFlight: true,
    };
  }

  private bodyEnvelope(
    kind: "message" | "ask",
    id: string,
    sender: SessionSummary,
    text: string,
    attachments: Attachment[],
  ): PeerEnvelope {
    return {
      type: "session_comms",
      version: 1,
      kind,
      id,
      sender: senderOf(sender),
      body: text,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  private responseEnvelope(response: {
    kind: "reply" | "receipt" | "cancel-request";
    sender: SessionSummary;
    replyTo: string;
    body: string;
    note?: string;
    attachments?: Attachment[];
  }): PeerEnvelope {
    return {
      type: "session_comms",
      version: 1,
      kind: response.kind,
      id: newID("msg"),
      replyTo: response.replyTo,
      sender: senderOf(response.sender),
      body: response.body,
      ...(response.note === undefined ? {} : { note: response.note }),
      ...(response.attachments === undefined || response.attachments.length === 0
        ? {}
        : { attachments: response.attachments }),
    };
  }

  /** Shared admission: durable intent, retention, queue, and unconfirmed-outcome reporting. */
  private async admit(admission: Admission): Promise<void> {
    const { request, envelope, kind, targetID, senderID, label } = admission;
    if (admission.requireConnected) await this.requireConnected(targetID);
    await this.intent(request, "admission", label);
    if (admission.requireConnected) {
      try {
        await this.requireConnected(targetID);
      } catch (error) {
        request.pending = undefined;
        request.state = "failed";
        request.failure = messageOf(error);
        request.inFlight = false;
        this.retain(request);
        await this.tryWrite(request);
        await this.prune();
        await this.emit(request);
        throw error;
      }
    }
    this.retain(request);
    admission.onRetained?.();
    try {
      const admissionID = await this.queue(
        targetID,
        envelope,
        kind,
        request.id,
        senderID,
        request.messageID,
      );
      if (admissionID !== undefined) request.admissionID = admissionID;
    } catch (error) {
      request.state = "uncertain";
      request.uncertain = "admission";
      request.failure = messageOf(error);
      request.inFlight = false;
      request.pending = undefined;
      admission.onFailure?.();
      await this.tryWrite(request);
      await this.prune();
      await this.emit(request);
      throw new SessionCommsError(
        `${label} admission is unconfirmed: ${messageOf(error)}. Do not resend automatically.`,
      );
    }
    request.inFlight = false;
  }

  /** Shared durable transition: intent, queue, and unconfirmed-outcome reporting. */
  private async deliver(request: RequestRecord, delivery: Delivery): Promise<void> {
    await this.intent(request, delivery.action, delivery.intent);
    try {
      await this.queue(delivery.recipientID, delivery.envelope, delivery.kind, request.id, delivery.senderID);
    } catch (error) {
      request.state = "uncertain";
      request.uncertain = delivery.action;
      request.failure = messageOf(error);
      request.pending = undefined;
      await this.tryWrite(request);
      await this.prune();
      await this.emit(request);
      throw new SessionCommsError(
        `${delivery.subject} delivery is unconfirmed: ${messageOf(error)}. Do not resend automatically.`,
      );
    }
  }

  /** Acknowledgment and cancellation share notice construction and delivery. */
  private async deliverNotice(notice: {
    sessionID: string;
    request: RequestRecord;
    action: "acknowledge" | "cancel";
    kind: "receipt" | "cancel-request";
    recipientID: string;
    note: string;
    body: string;
    subject: string;
    intent: string;
  }): Promise<void> {
    const sender = await senderSession(this.ctx, notice.sessionID);
    await this.deliver(notice.request, {
      action: notice.action,
      envelope: this.responseEnvelope({
        kind: notice.kind,
        sender,
        replyTo: notice.request.id,
        note: notice.note,
        body: notice.body,
      }),
      kind: notice.kind,
      recipientID: notice.recipientID,
      senderID: sender.id,
      intent: notice.intent,
      subject: notice.subject,
    });
  }

  /** Records the completed transition, then prunes and emits. */
  private async complete(
    request: RequestRecord,
    label: string,
    options: { armTimeoutMs?: number; onFailure?: () => void; pruneOnSuccess?: boolean } = {},
  ): Promise<void> {
    try {
      await this.confirm(request, label);
    } catch (error) {
      options.onFailure?.();
      await this.prune();
      throw error;
    }
    if (options.pruneOnSuccess !== false) await this.prune();
    if (options.armTimeoutMs !== undefined) this.armWaiter(request.id, options.armTimeoutMs);
    await this.emit(request);
  }

  private assertFollowup(request: RequestRecord): void {
    if (request.state === "failed") {
      throw new SessionCommsError(
        `Request ${quote(request.id)} was not delivered; no protocol follow-up was queued.`,
      );
    }
    if (request.uncertain === "admission" && request.admissionID === undefined) {
      throw new SessionCommsError(
        `Request ${quote(request.id)} has an unresolved admission; no protocol follow-up was queued.`,
      );
    }
  }

  private requestFor(replyTo: string, sessionID: string): RequestRecord {
    const request = this.requests.get(replyTo);
    if (!request) throw new SessionCommsError(`Unknown or expired request ${quote(replyTo)}.`);
    if (request.to !== sessionID) {
      throw new SessionCommsError(`Session ${quote(sessionID)} is not the target of request ${quote(request.id)}.`);
    }
    this.assertFollowup(request);
    return request;
  }

  async send(
    input: {
      sessionID: string;
      target: string;
      text: string;
      attachments: Attachment[];
      directory?: string;
    },
    origin: Origin = {},
  ): Promise<{ request: RequestRecord; target: SessionSummary }> {
    await this.init();
    const text = requiredText(input.text);
    const agentTool = origin.via === "tool";
    const target = await this.resolveTarget(input.sessionID, input.target, input.directory, agentTool);
    await this.assertPermission(input.sessionID, "session_comms.send", target.id, origin);
    const sender = await senderSession(this.ctx, input.sessionID);
    const request = this.newRequest("message", sender.id, target.id, text, input.attachments);
    const label = `Session Comms message ${request.id}`;
    await this.admit({
      request,
      envelope: this.bodyEnvelope("message", request.id, sender, text, input.attachments),
      kind: "message",
      targetID: target.id,
      senderID: sender.id,
      label,
      ...(agentTool ? { requireConnected: true } : {}),
    });
    await this.complete(request, label);
    return { request, target };
  }

  async ask(
    input: {
      sessionID: string;
      target: string;
      text: string;
      attachments: Attachment[];
      directory?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
    origin: Origin = {},
  ): Promise<{ result: AskResult; target: SessionSummary }> {
    await this.init();
    const text = requiredText(input.text);
    const timeoutMs = input.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ASK_TIMEOUT_MS) {
      throw new SessionCommsError(`timeoutMs must be an integer from 1 to ${MAX_ASK_TIMEOUT_MS}.`);
    }
    if (input.signal?.aborted) throw new SessionCommsError("Ask aborted before delivery.");
    const agentTool = origin.via === "tool";
    const target = await this.resolveTarget(input.sessionID, input.target, input.directory, agentTool);
    await this.assertPermission(input.sessionID, "session_comms.ask", target.id, origin);
    const sender = await senderSession(this.ctx, input.sessionID);
    if (this.waiters.size >= MAX_RETAINED_REQUESTS) {
      throw new SessionCommsError(
        `Too many pending asks (limit ${MAX_RETAINED_REQUESTS}). Wait for a reply, timeout, or abort before asking again.`,
      );
    }
    const request = this.newRequest("ask", sender.id, target.id, text, input.attachments);
    const label = `Session Comms ask ${request.id}`;
    let resultPromise!: Promise<AskResult>;
    await this.admit({
      request,
      envelope: this.bodyEnvelope("ask", request.id, sender, text, input.attachments),
      kind: "ask",
      targetID: target.id,
      senderID: sender.id,
      label,
      ...(agentTool ? { requireConnected: true } : {}),
      onRetained: () => {
        resultPromise = this.createWaiter(request, input.signal);
      },
      onFailure: () => this.settle(request.id, { status: "aborted", request }),
    });
    if (this.disposed) return { result: await resultPromise, target };
    await this.complete(request, label, {
      armTimeoutMs: timeoutMs,
      onFailure: () => this.settle(request.id, { status: "aborted", request }),
    });
    const result = await resultPromise;
    return { result, target };
  }

  async reply(
    input: {
      sessionID: string;
      replyTo: string;
      text: string;
      attachments: Attachment[];
    },
    origin: Origin = {},
  ): Promise<{ request: RequestRecord; delivered: "waiting-ask" | "queued" }> {
    await this.init();
    const text = requiredText(input.text);
    const request = this.requestFor(input.replyTo, input.sessionID);
    if (request.state === "replied" || request.replyInFlight) {
      throw new SessionCommsError(`Duplicate reply for request ${quote(request.id)}.`);
    }
    if (request.uncertain === "reply") {
      throw new SessionCommsError(
        `Reply delivery for request ${quote(request.id)} is unconfirmed after an interruption. Do not resend automatically.`,
      );
    }
    request.replyInFlight = true;
    try {
      await this.assertPermission(input.sessionID, "session_comms.reply", request.from, origin);
      const sender = await senderSession(this.ctx, input.sessionID);
      const envelope = this.responseEnvelope({
        kind: "reply",
        sender,
        replyTo: request.id,
        body: text,
        attachments: input.attachments,
      });
      const label = `Reply for request ${request.id}`;
      if (this.waiters.has(request.id)) {
        this.markReplied(request, text);
        this.settle(request.id, { status: "replied", request, envelope });
        await this.complete(request, label, { pruneOnSuccess: false });
        return { request, delivered: "waiting-ask" };
      }
      await this.deliver(request, {
        action: "reply",
        envelope,
        kind: "reply",
        recipientID: request.from,
        senderID: sender.id,
        intent: label,
        subject: `Reply ${request.id}`,
      });
      this.markReplied(request, text);
      await this.complete(request, label);
      return { request, delivered: "queued" };
    } finally {
      request.replyInFlight = false;
    }
  }

  async acknowledge(
    input: { sessionID: string; replyTo: string },
    origin: Origin = {},
  ): Promise<{ request: RequestRecord; duplicate: boolean }> {
    await this.init();
    const request = this.requestFor(input.replyTo, input.sessionID);
    if (request.acknowledgedAt !== undefined) {
      return { request, duplicate: true };
    }
    if (request.ackInFlight) {
      throw new SessionCommsError(`Acknowledgment already in progress for request ${quote(request.id)}.`);
    }
    if (request.uncertain === "acknowledge") {
      throw new SessionCommsError(
        `Acknowledgment for request ${quote(request.id)} is unconfirmed after an interruption. Do not resend automatically.`,
      );
    }
    request.ackInFlight = true;
    try {
      await this.assertPermission(input.sessionID, "session_comms.acknowledge", request.from, origin);
      const label = `Acknowledgment for request ${request.id}`;
      await this.deliverNotice({
        sessionID: input.sessionID,
        request,
        action: "acknowledge",
        kind: "receipt",
        recipientID: request.from,
        note: "acknowledged",
        body: `Peer acknowledged Session Comms request ${request.id}. Queue admission is not processing; this receipt confirms observation only.`,
        subject: `Acknowledgment ${request.id}`,
        intent: label,
      });
      request.acknowledgedAt = Date.now();
      if (request.state !== "replied" && request.state !== "cancel-requested") {
        request.state = "acknowledged";
      }
      await this.complete(request, label);
      return { request, duplicate: false };
    } finally {
      request.ackInFlight = false;
    }
  }

  async cancel(
    input: { sessionID: string; replyTo: string },
    origin: Origin = {},
  ): Promise<{
    request: RequestRecord;
    noticeDelivered: boolean;
    duplicate: boolean;
  }> {
    await this.init();
    const request = this.requests.get(input.replyTo);
    if (!request) throw new SessionCommsError(`Unknown or expired request ${quote(input.replyTo)}.`);
    if (request.from !== input.sessionID) {
      throw new SessionCommsError(`Only the requesting session can cancel request ${quote(request.id)}.`);
    }
    this.assertFollowup(request);
    if (request.cancelRequestedAt !== undefined) {
      return { request, noticeDelivered: true, duplicate: true };
    }
    if (request.state === "replied") {
      return { request, noticeDelivered: false, duplicate: false };
    }
    if (request.cancelInFlight) {
      throw new SessionCommsError(`Cancellation already in progress for request ${quote(request.id)}.`);
    }
    if (request.uncertain === "cancel") {
      throw new SessionCommsError(
        `Cancellation notice for request ${quote(request.id)} is unconfirmed after an interruption. Do not resend automatically.`,
      );
    }
    request.cancelInFlight = true;
    try {
      await this.assertPermission(input.sessionID, "session_comms.cancel", request.to, origin);
      if (request.repliedAt !== undefined) {
        return { request, noticeDelivered: false, duplicate: false };
      }
      const label = `Cancellation notice for request ${request.id}`;
      await this.deliverNotice({
        sessionID: input.sessionID,
        request,
        action: "cancel",
        kind: "cancel-request",
        recipientID: request.to,
        note: "cancellation-requested",
        body: `Cancellation requested for Session Comms request ${request.id}. The SDK cannot retract admitted input; work may already be processed.`,
        subject: `Cancellation notice ${request.id}`,
        intent: label,
      });
      request.cancelRequestedAt = Date.now();
      request.state = "cancel-requested";
      await this.complete(request, label);
      return { request, noticeDelivered: true, duplicate: false };
    } finally {
      request.cancelInFlight = false;
    }
  }

  async handover(
    input: {
      sessionID: string;
      target: string;
      summary: string;
      task?: string;
      attachments: Attachment[];
      directory?: string;
    },
    origin: Origin = {},
  ): Promise<{ request: RequestRecord; target: SessionSummary }> {
    await this.init();
    const summary = boundedText(input.summary, "Handover summary", MAX_SUMMARY_CHARS);
    const task =
      input.task === undefined ? undefined : boundedText(input.task, "Handover task", MAX_TASK_CHARS);
    const agentTool = origin.via === "tool";
    const target = await this.resolveTarget(input.sessionID, input.target, input.directory, agentTool);
    await this.assertPermission(input.sessionID, "session_comms.handover", target.id, origin);
    const sender = await senderSession(this.ctx, input.sessionID);
    const request = this.newRequest("handover", sender.id, target.id, summary, input.attachments);
    const label = `Session Comms handover ${request.id}`;
    await this.admit({
      request,
      envelope: {
        type: "session_comms",
        version: 1,
        kind: "handover",
        id: request.id,
        sender: senderOf(sender),
        summary,
        ...(task === undefined ? {} : { task }),
        ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      },
      kind: "handover",
      targetID: target.id,
      senderID: sender.id,
      label,
      ...(agentTool ? { requireConnected: true } : {}),
    });
    await this.complete(request, label);
    return { request, target };
  }

  async name(
    input: { sessionID: string; alias?: string; clear?: boolean },
    origin: Origin = {},
  ): Promise<{ alias: string | null; title: string | null }> {
    return this.coordination.withNameMutex(() => this.nameLocked(input, origin));
  }

  private async nameLocked(
    input: { sessionID: string; alias?: string; clear?: boolean },
    origin: Origin,
  ): Promise<{ alias: string | null; title: string | null }> {
    const session = await currentSession(this.ctx, input.sessionID);
    const record = await readAliasRecord(this.ctx, input.sessionID);
    const legacy = await loadAliases(this.ctx);

    if (!input.clear && input.alias === undefined) {
      const legacyAlias = Object.entries(legacy).find(([, id]) => id === input.sessionID)?.[0];
      return { alias: record?.alias ?? legacyAlias ?? null, title: session.title ?? null };
    }

    await this.assertPermission(input.sessionID, "session_comms.name", input.sessionID, origin);

    if (input.clear) {
      if (!record) {
        const legacyAlias = Object.entries(legacy).find(([, id]) => id === input.sessionID)?.[0];
        throw new SessionCommsError(
          legacyAlias
            ? `This session has legacy alias ${quote(legacyAlias)} only. Set a native alias before clearing.`
            : "This session has no native alias to clear.",
        );
      }
      if (session.title === record.alias) {
        await this.ctx.session.update({
          sessionID: input.sessionID,
          title: record.previousTitle,
        });
      }
      await removeAliasRecord(this.ctx, input.sessionID);
      const updated = await currentSession(this.ctx, input.sessionID);
      return { alias: null, title: updated.title ?? null };
    }

    if (input.alias === undefined) {
      const legacyAlias = Object.entries(legacy).find(([, id]) => id === input.sessionID)?.[0];
      return { alias: record?.alias ?? legacyAlias ?? null, title: session.title ?? null };
    }

    const alias = input.alias.trim();
    if (!ALIAS_PATTERN.test(alias)) {
      throw new SessionCommsError(
        "Alias must be 1-64 letters, digits, dots, underscores, or hyphens, and start with a letter or digit.",
      );
    }
    if (FULL_SESSION_ID.test(alias)) {
      throw new SessionCommsError("Alias must not use a full session ID shape.");
    }
    const legacyOwner = Object.hasOwn(legacy, alias) ? legacy[alias] : undefined;
    if (legacyOwner && legacyOwner !== input.sessionID) {
      throw new SessionCommsError(`Alias ${quote(alias)} already belongs to ${quote(legacyOwner)}.`);
    }
    const sessions = await listSessions(this.ctx);
    const collision = sessions.find(
      (other) =>
        other.id !== input.sessionID && (other.id === alias || other.title === alias),
    );
    if (collision) {
      throw new SessionCommsError(`Alias ${quote(alias)} matches existing session ${quote(collision.id)}.`);
    }
    const previousTitle =
      record && session.title === record.alias ? record.previousTitle : (session.title ?? "");
    const nextRecord = {
      alias,
      previousTitle: previousTitle === alias ? "" : previousTitle,
    };
    try {
      await writeAliasRecord(this.ctx, input.sessionID, nextRecord);
      await this.ctx.session.update({ sessionID: input.sessionID, title: alias });
    } catch (error) {
      try {
        if (record) {
          await writeAliasRecord(this.ctx, input.sessionID, record);
        } else {
          await removeAliasRecord(this.ctx, input.sessionID);
        }
      } catch {
        // Keep the original title update error. The rollback record is retryable on clear.
      }
      throw error;
    }
    return { alias, title: alias };
  }
}
