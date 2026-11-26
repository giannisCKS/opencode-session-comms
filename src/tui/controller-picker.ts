import type { RosterEntry } from "../rpc.js";
import type { SelectOption } from "./controller.js";
import { TITLE, type ControllerHost } from "./controller-host.js";
import { peerDetail, peerTitle } from "./display.js";

const ACTIONS: readonly SelectOption<string>[] = [
  {
    title: "Message a session",
    value: "message",
    description: "Queue a message. Delivery is not a reply.",
  },
  {
    title: "Ask a session",
    value: "ask",
    description: "Queue a question and wait for a bounded reply.",
  },
  {
    title: "Hand over to a session",
    value: "handover",
    description: "Send an explicit summary and optional next task.",
  },
  {
    title: "Incoming requests",
    value: "inbox",
    description: "Reply or acknowledge a request.",
  },
  {
    title: "Cancel an outgoing request",
    value: "cancel-outgoing",
    description: "Request cancellation. Cannot retract delivered text.",
  },
  {
    title: "Outgoing receipts",
    value: "receipts",
    description: "Show recent request states.",
  },
];

export function matchingOptions<Value>(
  query: string,
  all: readonly SelectOption<Value>[],
): readonly SelectOption<Value>[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return all;
  return all.filter((option) =>
    `${option.title} ${option.description ?? ""}`.toLowerCase().includes(needle),
  );
}

export async function chooseAction(host: ControllerHost): Promise<string | undefined> {
  return host.deps.dialog.select<string>({
    title: TITLE,
    placeholder: "Choose a Session Comms action",
    options: ACTIONS,
  });
}

export async function pickPeer(
  host: ControllerHost,
  self: string,
): Promise<RosterEntry | undefined> {
  const roster = await host.deps.rpc.list({});
  const peers = roster.sessions.filter(
    (entry) => entry.id !== self && entry.state !== "archived",
  );
  if (peers.length === 0) {
    host.notify("No other sessions are available.", "warning");
    return undefined;
  }
  const formatPath = host.deps.formatPath ?? ((value: string) => value);
  const options = peers.map((entry) => ({
    title: peerTitle(entry),
    value: entry.id,
    description: peerDetail(entry, formatPath),
  }));
  const selected = await host.deps.dialog.select<string>({
    title: "Send to session",
    placeholder: "Search sessions",
    options,
    search: matchingOptions,
  });
  if (selected === undefined) return undefined;
  return peers.find((entry) => entry.id === selected);
}
