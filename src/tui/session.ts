export type ActiveRoute =
  | { readonly type: "home" }
  | { readonly type: "session"; readonly sessionID: string }
  | { readonly type: "plugin"; readonly id: string; readonly name: string };

/**
 * Read-only view of the host's own navigation state. The picker must never
 * guess its own session from a hardcoded ID or from a peer roster.
 */
export interface ActiveSessionSource {
  readonly route: () => ActiveRoute;
  readonly panel: () => { readonly sessionID: string } | undefined;
  readonly tabs: () => readonly { readonly sessionID: string; readonly active: boolean }[];
}

function usableSessionID(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveActiveSession(source: ActiveSessionSource): string | undefined {
  const route = source.route();
  if (route.type === "session") {
    const fromRoute = usableSessionID(route.sessionID);
    if (fromRoute) return fromRoute;
  }

  const fromPanel = usableSessionID(source.panel()?.sessionID);
  if (fromPanel) return fromPanel;

  for (const tab of source.tabs()) {
    if (!tab.active) continue;
    const fromTab = usableSessionID(tab.sessionID);
    if (fromTab) return fromTab;
  }

  return undefined;
}
