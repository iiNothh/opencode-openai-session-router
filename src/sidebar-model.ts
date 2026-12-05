import type { AccountsSnapshot } from "./panel-contract";

export interface SidebarSession {
  readonly id: string;
  readonly parentID?: string;
  readonly agent?: string;
  readonly title?: string;
  readonly time: {
    readonly updated: number;
    readonly busy?: number;
    readonly idle?: number;
  };
}

export interface SidebarRow {
  readonly sessionID: string;
  readonly agent: string;
  readonly accountIndex: number | null;
  readonly orchestrator: boolean;
  readonly title: string;
}

export const BASELINE_SESSIONS = 10;
export const BASELINE_CHILDREN = BASELINE_SESSIONS - 1;
export const PAGE_SIZE = 10;

export interface SidebarAgent {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly hidden?: boolean;
}

export interface RouterSnapshotLike {
  readonly enabled: boolean;
  readonly instanceID: string;
  readonly revision: number;
  readonly assignments: readonly {
    readonly sessionID: string;
    readonly accountIndex: number | null;
  }[];
}

export interface SnapshotEpochState {
  readonly snapshot?: RouterSnapshotLike;
  readonly requestToken: number;
  readonly requestBaseInstanceID?: string;
  readonly requestBaseRevision?: number;
  readonly retiredInstanceIDs: ReadonlySet<string>;
}

export function initialSnapshotEpochState(): SnapshotEpochState {
  return { requestToken: 0, retiredInstanceIDs: new Set() };
}

export function beginSnapshotRequest(state: SnapshotEpochState): SnapshotEpochState {
  return {
    ...state,
    requestToken: state.requestToken + 1,
    requestBaseInstanceID: state.snapshot?.instanceID,
    requestBaseRevision: state.snapshot?.revision,
  };
}

export function snapshotRequestIsAuthoritative(
  state: SnapshotEpochState,
  requestToken: number,
  baseInstanceID?: string,
  baseRevision?: number,
): boolean {
  return state.requestToken === requestToken &&
    state.snapshot?.instanceID === baseInstanceID &&
    state.snapshot?.revision === baseRevision;
}

export function acceptSnapshotEvent(
  state: SnapshotEpochState,
  incoming: RouterSnapshotLike,
): SnapshotEpochState {
  if (state.retiredInstanceIDs.has(incoming.instanceID)) return state;
  const current = state.snapshot;
  if (current?.instanceID === incoming.instanceID && incoming.revision < current.revision) return state;
  if (current?.instanceID === incoming.instanceID) return { ...state, snapshot: incoming };
  const retired = new Set(state.retiredInstanceIDs);
  if (current) retired.add(current.instanceID);
  return {
    snapshot: incoming,
    requestToken: state.requestToken + 1,
    retiredInstanceIDs: retired,
  };
}

export function acceptSnapshotFetch(
  state: SnapshotEpochState,
  incoming: RouterSnapshotLike,
  requestToken: number,
): SnapshotEpochState {
  if (requestToken !== state.requestToken || state.retiredInstanceIDs.has(incoming.instanceID)) return state;
  const current = state.snapshot;
  if (current?.instanceID === incoming.instanceID) {
    return incoming.revision < current.revision ? state : { ...state, snapshot: incoming };
  }
  if (current && current.instanceID !== state.requestBaseInstanceID) return state;
  const retired = new Set(state.retiredInstanceIDs);
  if (current) retired.add(current.instanceID);
  return { ...state, snapshot: incoming, retiredInstanceIDs: retired };
}

export function navigateSidebarRow(
  sessionID: string,
  navigate: (sessionID: string) => void,
): void {
  navigate(sessionID);
}

export function moreCount(totalChildren: number, visibleChildren: number): number {
  return Math.min(PAGE_SIZE, Math.max(0, totalChildren - visibleChildren));
}

export function nextVisibleChildren(visibleChildren: number, totalChildren: number): number {
  return visibleChildren + moreCount(totalChildren, visibleChildren);
}

export function toggleSidebarCollapsed(collapsed: boolean): boolean {
  return !collapsed;
}

export interface AccountsEpochState {
  readonly snapshot?: AccountsSnapshot;
  readonly retiredInstanceIDs: ReadonlySet<string>;
}

export function initialAccountsEpochState(): AccountsEpochState {
  return { retiredInstanceIDs: new Set() };
}

export function acceptAccountsSnapshot(
  state: AccountsEpochState,
  incoming: AccountsSnapshot,
): AccountsEpochState {
  if (state.retiredInstanceIDs.has(incoming.instanceID)) return state;
  const current = state.snapshot;
  if (current?.instanceID === incoming.instanceID) {
    return incoming.revision < current.revision ? state : { ...state, snapshot: incoming };
  }
  const retiredInstanceIDs = new Set(state.retiredInstanceIDs);
  if (current) retiredInstanceIDs.add(current.instanceID);
  return { snapshot: incoming, retiredInstanceIDs };
}

export function acceptAccountUpdate(
  state: AccountsEpochState,
  incoming: AccountsSnapshot,
  base?: AccountsSnapshot,
): AccountsEpochState {
  const current = state.snapshot;
  if (current && base && current !== base) {
    if (current.instanceID !== incoming.instanceID) return state;
    if (current.revision > incoming.revision) return state;
  } else if (current && !base && current.instanceID !== incoming.instanceID) {
    return state;
  }
  return acceptAccountsSnapshot(state, incoming);
}

export interface PrimaryPointerEvent {
  readonly button: number;
  readonly x: number;
  readonly y: number;
  readonly isDragging?: boolean;
  readonly stopPropagation: () => void;
  readonly preventDefault: () => void;
}

export function createPrimaryClickHandler(activate: (target: string) => void) {
  let pressed: { readonly target: string; readonly x: number; readonly y: number } | undefined;
  const consume = (event: PrimaryPointerEvent) => {
    event.stopPropagation();
    event.preventDefault();
  };
  return {
    down(target: string, event: PrimaryPointerEvent) {
      consume(event);
      pressed = event.button === 0 && !event.isDragging
        ? { target, x: event.x, y: event.y }
        : undefined;
    },
    up(target: string, event: PrimaryPointerEvent): boolean {
      consume(event);
      const matchingTarget = pressed?.target === target;
      const completedClick = event.button === 0 &&
        (!event.isDragging || (pressed?.x === event.x && pressed?.y === event.y));
      pressed = undefined;
      if (matchingTarget && completedClick) activate(target);
      return matchingTarget && completedClick;
    },
    cancel(target: string, event: PrimaryPointerEvent) {
      consume(event);
      if (pressed?.target === target) pressed = undefined;
    },
    cancelAll(event: PrimaryPointerEvent) {
      consume(event);
      pressed = undefined;
    },
    invalidate(target: string) {
      if (pressed?.target === target) pressed = undefined;
    },
    clear() {
      pressed = undefined;
    },
  };
}

export interface RoutingToggleOptions {
  readonly snapshot?: RouterSnapshotLike;
  readonly directory?: string;
  readonly isPending: () => boolean;
  readonly setPending: (pending: boolean) => void;
  readonly isCurrent: () => boolean;
  readonly setEnabled: (enabled: boolean, directory: string) => Promise<RouterSnapshotLike>;
  readonly accept: (snapshot: RouterSnapshotLike) => void;
  readonly fail: () => void;
}

export async function requestRoutingToggle(options: RoutingToggleOptions): Promise<void> {
  if (!options.snapshot || !options.directory || options.isPending() || !options.isCurrent()) return;
  options.setPending(true);
  try {
    const result = await options.setEnabled(!options.snapshot.enabled, options.directory);
    if (options.isCurrent()) options.accept(result);
  } catch {
    if (options.isCurrent()) options.fail();
  } finally {
    if (options.isCurrent()) options.setPending(false);
  }
}

function visibleTitle(agent: string, title: string | undefined, sessionID: string): string {
  const role = agent.trim() || "Unknown";
  const nativeTitle = title || sessionID.slice(-8);
  if (!title) return `${role}: ${nativeTitle}`;
  if (nativeTitle.toLocaleLowerCase().startsWith(`${role.toLocaleLowerCase()}:`)) return nativeTitle;
  return `${role}: ${nativeTitle}`;
}

export function projectSidebar(
  rootID: string,
  sessions: readonly SidebarSession[],
  accountBySession: ReadonlyMap<string, number | null>,
  visibleChildren = BASELINE_CHILDREN,
  agents: readonly SidebarAgent[] = [],
): { rows: SidebarRow[]; totalChildren: number } {
  const root = sessions.find((session) => session.id === rootID);
  if (!root || root.parentID) return { rows: [], totalChildren: 0 };

  const descendants = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const session of sessions) {
      if (session.parentID === rootID || (session.parentID && descendants.has(session.parentID))) {
        if (session.id !== rootID && !descendants.has(session.id)) {
          descendants.add(session.id);
          changed = true;
        }
      }
    }
  }

  const children = sessions
    .filter((session) => descendants.has(session.id))
    .sort((a, b) =>
      Math.max(b.time.updated, b.time.busy ?? 0, b.time.idle ?? 0) -
        Math.max(a.time.updated, a.time.busy ?? 0, a.time.idle ?? 0) ||
      a.id.localeCompare(b.id),
    );
  return {
    totalChildren: children.length,
    rows: [
      {
        sessionID: root.id,
        agent: "orchestrator",
        accountIndex: accountBySession.get(root.id) ?? null,
        orchestrator: true,
        title: visibleTitle("Orchestrator", root.title, root.id),
      },
      ...children.slice(0, visibleChildren).map((session) => ({
        sessionID: session.id,
        agent: agents.find((agent) => agent.id === session.agent)?.name ?? session.agent ?? "Unknown",
        accountIndex: accountBySession.get(session.id) ?? null,
        orchestrator: false,
        title: visibleTitle(
          agents.find((agent) => agent.id === session.agent)?.name ?? session.agent ?? "Unknown",
          session.title,
          session.id,
        ),
      })),
    ],
  };
}
