import { usePlugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { AgentInfo, SessionInfo } from "@opencode/client";
import {
  acceptSnapshotEvent,
  acceptSnapshotFetch,
  beginSnapshotRequest,
  BASELINE_CHILDREN,
  createPrimaryClickHandler,
  initialSnapshotEpochState,
  moreCount,
  nextVisibleChildren,
  navigateSidebarRow,
  projectSidebar,
  requestRoutingToggle,
  type PrimaryPointerEvent,
  snapshotRequestIsAuthoritative,
  toggleSidebarCollapsed,
} from "./sidebar-model";
import type { SidebarAgent, SidebarRow, SnapshotEpochState } from "./sidebar-model";
import { categoricalAgentPalette, resolveAgentColor, resolveHoverBackground, themeColor } from "./sidebar-colors";
import type { SidebarColor } from "./sidebar-colors";
import { RouterRpc } from "./rpc";
import { openAccountsMenu } from "./account-menu";

const COLORS = {
  green: "#168a58",
  red: "#bd4650",
  slate: "#7f8da3",
  white: "#ffffff",
};

export function pointerWithinRenderable(
  currentTarget: {
    readonly screenX: number;
    readonly screenY: number;
    readonly width: number;
    readonly height: number;
  } | null,
  x: number,
  y: number,
): boolean {
  if (!currentTarget) return false;
  return x >= currentTarget.screenX &&
    x < currentTarget.screenX + currentTarget.width &&
    y >= currentTarget.screenY &&
    y < currentTarget.screenY + currentTarget.height;
}

export function SessionSidebar(props: { sessionID: string }) {
  const ctx = usePlugin();
  const [visibleChildren, setVisibleChildren] = createSignal(BASELINE_CHILDREN);
  const [listCollapsed, setListCollapsed] = createSignal(false);
  const [epochState, setEpochState] = createSignal<SnapshotEpochState>(initialSnapshotEpochState());
  const [rpcError, setRpcError] = createSignal(false);
  const [toggleError, setToggleError] = createSignal(false);
  const [togglePending, setTogglePending] = createSignal(false);
  const [sessionTree, setSessionTree] = createSignal<SessionInfo[]>([]);
  const [isRoot, setIsRoot] = createSignal(false);
  const [treeError, setTreeError] = createSignal(false);
  let locationEpoch = 0;
  type RootLocation = { readonly directory: string };
  const [rootLocation, setRootLocation] = createSignal<RootLocation | undefined>(undefined, {
    equals: (a, b) => a?.directory === b?.directory,
  });
  let closeAccountsMenu: (() => void) | undefined;
  let accountsMenuDirectory: string | undefined;
  const rootID = () => props.sessionID;
  const theme = () => ctx.theme as unknown;
  const muted = createMemo(() => themeColor(theme(), [["text", "muted"], ["text", "subdued"]], COLORS.slate));
  const accent = createMemo(() => themeColor(theme(), [["hue", "interactive", 200]], "#54b8d4"));
  const hoverBackground = createMemo(() => resolveHoverBackground(theme()));
  const palette = createMemo(() => categoricalAgentPalette(
    (ctx.theme as unknown as { categorical?: unknown } | undefined)?.categorical,
  ));
  const agents = createMemo<SidebarAgent[]>(() => {
    const location = ctx.location ?? ctx.data.location.default();
    return (ctx.data.location.agent.list(location) ?? [])
      .map((agent: AgentInfo) => ({
        id: agent.id,
        name: agent.name,
        color: agent.color,
        hidden: agent.hidden,
      }));
  });
  const agentColor = (agentID: string) => resolveAgentColor(agentID, agents(), palette(), muted());

  createEffect(() => {
    const directory = rootLocation()?.directory;
    if (accountsMenuDirectory && (!isRoot() || directory !== accountsMenuDirectory)) {
      closeAccountsMenu?.();
      closeAccountsMenu = undefined;
      accountsMenuDirectory = undefined;
    }
  });

  // Plugin Data is a cache, not a guaranteed session index.
  createEffect(() => {
    const sessionID = props.sessionID;
    let disposed = false;
    let requestID = 0;
    let reloadQueued = false;
    setVisibleChildren(BASELINE_CHILDREN);
    setListCollapsed(false);
    setIsRoot(false);
    setRootLocation(undefined);
    setTreeError(false);
    setSessionTree([]);
    const load = async () => {
      const currentRequest = ++requestID;
      const isCurrent = () => !disposed && currentRequest === requestID;
      try {
        let active = await ctx.client.session.get({ sessionID });
        if (!isCurrent()) return;
        const seen = new Set<string>([active.id]);
        while (active.parentID && !seen.has(active.parentID)) {
          seen.add(active.parentID);
          active = await ctx.client.session.get({ sessionID: active.parentID });
          if (!isCurrent()) return;
        }
        if (active.id !== sessionID || active.parentID) return;
        const sessionLocation = active.location as RootLocation;
        if (rootLocation()?.directory && rootLocation()!.directory !== sessionLocation.directory) {
          closeAccountsMenu?.();
          closeAccountsMenu = undefined;
          accountsMenuDirectory = undefined;
        }
        setRootLocation({ directory: sessionLocation.directory });
        setIsRoot(true);
        setSessionTree((previous) => previous.some((item) => item.id === active.id)
          ? previous.map((item) => item.id === active.id ? active : item)
          : [active, ...previous]);
        setTreeError(false);
        const collected = new Map<string, SessionInfo>([[active.id, active]]);
        const pending = [active.id];
        while (pending.length) {
          const parentID = pending.pop()!;
          let cursor: string | undefined;
          do {
            const page = await ctx.client.session.list({ parentID, order: "desc", limit: 100, cursor });
            if (!isCurrent()) return;
            for (const child of page.data) {
              if (!collected.has(child.id)) {
                collected.set(child.id, child);
                pending.push(child.id);
              }
            }
            cursor = page.cursor.next ?? undefined;
          } while (cursor);
        }
        if (!isCurrent()) return;
        setSessionTree([...collected.values()]);
        setTreeError(false);
      } catch {
        if (isCurrent()) setTreeError(true);
      }
    };
    void load();
    const queueLoad = () => {
      if (disposed || reloadQueued) return;
      reloadQueued = true;
      queueMicrotask(() => {
        reloadQueued = false;
        if (!disposed) void load();
      });
    };
    const offEvents = ctx.data.listen(({ details }) => {
      let eventSessionID: string;
      let parentID: string | undefined;
      if (details.type === "session.created") {
        eventSessionID = details.data.sessionID;
        parentID = details.data.parentID;
      } else if (
        details.type === "session.deleted" ||
        details.type === "session.moved" ||
        details.type === "session.execution.started" ||
        details.type === "session.execution.succeeded" ||
        details.type === "session.execution.failed" ||
        details.type === "session.execution.interrupted"
      ) {
        eventSessionID = details.data.sessionID;
      } else {
        return;
      }
      const knownIDs = new Set(sessionTree().map((item) => item.id));
      if (eventSessionID === sessionID || knownIDs.has(eventSessionID) || knownIDs.has(parentID ?? "")) {
        queueLoad();
      }
    });
    onCleanup(() => {
      disposed = true;
      offEvents();
      closeAccountsMenu?.();
      closeAccountsMenu = undefined;
      accountsMenuDirectory = undefined;
    });
  });

  // Subscribe before fetching. Revision checks prevent a late initial snapshot
  // from replacing a newer live event.
  createEffect(() => {
    if (!isRoot()) return;
    const location = rootLocation();
    if (!location) return;
    setVisibleChildren(BASELINE_CHILDREN);
    setEpochState(initialSnapshotEpochState());
    setRpcError(false);
    setToggleError(false);
    setTogglePending(false);
    const rpc = ctx.client.rpc(RouterRpc);
    let disposed = false;
    const lifecycle = ++locationEpoch;
    const refresh = () => {
      let requestToken = 0;
      const before = untrack(epochState);
      setEpochState((state) => {
        const next = beginSnapshotRequest(state);
        requestToken = next.requestToken;
        return next;
      });
      void rpc.snapshot({}, { location: { directory: location.directory } }).then((value) => {
        if (disposed) return;
        let accepted = false;
        setEpochState((state) => {
          const next = acceptSnapshotFetch(state, value, requestToken);
          accepted = next !== state;
          return next;
        });
        if (accepted) setRpcError(false);
      }).catch(() => {
        if (!disposed && snapshotRequestIsAuthoritative(epochState(), requestToken, before.snapshot?.instanceID, before.snapshot?.revision)) {
          setRpcError(true);
        }
      });
    };
    const off = rpc.events.on("changed", (event) => {
      if (disposed) return;
      const eventLocation = event.location as RootLocation;
      if (eventLocation.directory !== location.directory) return;
      setEpochState((state) => acceptSnapshotEvent(state, event.data));
      setRpcError(false);
    });
    const offConnected = ctx.data.on("server.connected", refresh);
    refresh();
    onCleanup(() => {
      disposed = true;
      if (locationEpoch === lifecycle) locationEpoch++;
      off();
      offConnected();
    });
  });

  const rows = createMemo(() => {
    const accounts = new Map<string, number | null>(
      (epochState().snapshot?.assignments ?? []).map((item) => [item.sessionID, item.accountIndex]),
    );
    return projectSidebar(rootID(), sessionTree(), accounts, visibleChildren(), agents());
  });

  const toggleRouting = () => {
    const snapshot = epochState().snapshot;
    const location = rootLocation();
    if (!snapshot || !location) return;
    const operationEpoch = locationEpoch;
    setToggleError(false);
    let requestToken = 0;
    void requestRoutingToggle({
      snapshot,
      directory: location.directory,
      isPending: togglePending,
      setPending: setTogglePending,
      isCurrent: () => locationEpoch === operationEpoch &&
        untrack(rootLocation)?.directory === location.directory,
      setEnabled: (enabled, directory) => {
        setEpochState((state) => {
          const next = beginSnapshotRequest(state);
          requestToken = next.requestToken;
          return next;
        });
        return ctx.client.rpc(RouterRpc).setEnabled({ enabled }, { location: { directory } });
      },
      accept: (value) => {
        setEpochState((state) => {
          const next = acceptSnapshotFetch(state, value, requestToken);
          if (next !== state) setRpcError(false);
          return next;
        });
      },
      fail: () => setToggleError(true),
    });
  };

  return (
    <Show when={isRoot()}>
      <SidebarView
        getRows={() => rows().rows}
        totalChildren={rows().totalChildren}
        visibleChildren={visibleChildren()}
        collapsed={listCollapsed()}
        enabled={epochState().snapshot?.enabled}
        togglePending={togglePending()}
        treeError={treeError()}
        rpcError={rpcError()}
        toggleError={toggleError()}
        accent={accent()}
        muted={muted()}
        hoverBackground={hoverBackground()}
        onAccounts={() => {
          const location = rootLocation();
          if (!location || !isRoot()) return;
          closeAccountsMenu?.();
          accountsMenuDirectory = location.directory;
          closeAccountsMenu = openAccountsMenu(
            ctx,
            location.directory,
            () => isRoot() && untrack(rootLocation)?.directory === location.directory,
          );
        }}
        rowColor={(row) => agentColor(
          sessionTree().find((session) => session.id === row.sessionID)?.agent ?? row.agent,
        )}
        onCollapse={() => setListCollapsed(toggleSidebarCollapsed(listCollapsed()))}
        onToggle={toggleRouting}
        onNavigate={(sessionID) => ctx.ui.router.navigate({ type: "session", sessionID })}
        onMore={() => setVisibleChildren((count) => nextVisibleChildren(count, rows().totalChildren))}
        onLess={() => setVisibleChildren(BASELINE_CHILDREN)}
      />
    </Show>
  );
}

interface SidebarViewProps {
  readonly getRows: () => readonly SidebarRow[];
  readonly totalChildren: number;
  readonly visibleChildren: number;
  readonly collapsed: boolean;
  readonly enabled?: boolean;
  readonly togglePending: boolean;
  readonly treeError: boolean;
  readonly rpcError: boolean;
  readonly toggleError: boolean;
  readonly accent: SidebarColor;
  readonly muted: SidebarColor;
  readonly hoverBackground: SidebarColor;
  readonly onAccounts?: () => void;
  readonly rowColor: (row: SidebarRow) => SidebarColor;
  readonly onCollapse: () => void;
  readonly onToggle: () => void;
  readonly onNavigate: (sessionID: string) => void;
  readonly onMore: () => void;
  readonly onLess: () => void;
}

export function SidebarView(props: SidebarViewProps) {
  const clicks = createPrimaryClickHandler((target) => {
    if (target === "collapse") props.onCollapse();
    else if (target === "accounts") props.onAccounts?.();
    else if (target === "toggle") props.onToggle();
    else if (target === "more") props.onMore();
    else if (target === "less") props.onLess();
    else if (target.startsWith("row:")) props.onNavigate(target.slice(4));
  });
  const statusColor = () => props.enabled === undefined
    ? "#626a78"
    : props.enabled ? COLORS.green : COLORS.red;
  const controlDown = (target: string, event: PrimaryPointerEvent) => clicks.down(target, event);
  const controlUp = (target: string, event: PrimaryPointerEvent) => clicks.up(target, event);
  const controlOut = (target: string, event: PrimaryPointerEvent & {
    readonly currentTarget: { readonly screenX: number; readonly screenY: number; readonly width: number; readonly height: number } | null;
  }) => {
    if (!pointerWithinRenderable(event.currentTarget, event.x, event.y)) clicks.cancel(target, event);
  };
  const [accountsHovered, setAccountsHovered] = createSignal(false);
  const rows = () => props.getRows();
  return (
    <box
      flexDirection="column"
      paddingTop={1}
      paddingBottom={1}
      paddingRight={1}
      onMouseUp={clicks.cancelAll}
      onMouseOut={(event) => {
        if (!pointerWithinRenderable(event.currentTarget, event.x, event.y)) clicks.cancelAll(event);
      }}
    >
      <box flexDirection="row" justifyContent="space-between">
        <box
          flexDirection="row"
          onMouseDown={(event) => controlDown("collapse", event)}
          onMouseUp={(event) => controlUp("collapse", event)}
          onMouseDrag={(event) => clicks.cancel("collapse", event)}
          onMouseOut={(event) => controlOut("collapse", event)}
        >
          <text selectable={false} fg={props.accent}>{props.collapsed ? "›" : "⌄"}</text>
          <text selectable={false} fg={props.accent}> ACCOUNT ROUTER · {rows().length}</text>
        </box>
        <box
          backgroundColor={props.hoverBackground}
          paddingLeft={1}
          paddingRight={1}
          onMouseDown={(event) => controlDown("accounts", event)}
          onMouseUp={(event) => controlUp("accounts", event)}
          onMouseDrag={(event) => clicks.cancel("accounts", event)}
          onMouseOver={() => setAccountsHovered(true)}
          onMouseOut={(event) => {
            controlOut("accounts", event);
            if (!pointerWithinRenderable(event.currentTarget, event.x, event.y)) setAccountsHovered(false);
          }}
        >
          <text selectable={false} fg={accountsHovered() ? COLORS.white : props.accent}>Accounts</text>
        </box>
        <box
          backgroundColor={statusColor()}
          paddingLeft={1}
          paddingRight={1}
          onMouseDown={(event) => controlDown("toggle", event)}
          onMouseUp={(event) => controlUp("toggle", event)}
          onMouseDrag={(event) => clicks.cancel("toggle", event)}
          onMouseOut={(event) => controlOut("toggle", event)}
        >
          <text selectable={false} fg={COLORS.white}>
            {props.togglePending ? "WAIT…" : props.enabled === undefined ? "…" : props.enabled ? "ON" : "OFF"}
          </text>
        </box>
      </box>
      <Show when={!props.collapsed}>
        <box flexDirection="column">
          <For each={rows()}>{(row) => {
            const [hovered, setHovered] = createSignal(false);
            const target = `row:${row.sessionID}`;
            onCleanup(() => clicks.invalidate(target));
            return (
              <box
                flexDirection="row"
                backgroundColor={hovered() ? props.hoverBackground : undefined}
              onMouseDown={(event) => clicks.down(target, event)}
              onMouseUp={(event) => clicks.up(target, event)}
              onMouseDrag={(event) => clicks.cancel(target, event)}
              onMouseOver={() => setHovered(true)}
              onMouseOut={(event) => {
                if (!pointerWithinRenderable(event.currentTarget, event.x, event.y)) {
                  clicks.cancel(target, event);
                  setHovered(false);
                  }
                }}
              >
                <text
                  width={3}
                  flexShrink={0}
                  wrapMode="none"
                  truncate
                  fg={row.accountIndex === null ? props.muted : props.accent}
                >{row.accountIndex === null ? "—" : `${row.accountIndex}`}</text>
                <text flexGrow={1} minWidth={0} wrapMode="none" truncate fg={props.rowColor(row)}>{row.title}</text>
              </box>
            );
          }}</For>
            <box flexDirection="row" alignItems="center" paddingTop={1}>
              <box
                onMouseDown={(event) => controlDown("more", event)}
                onMouseUp={(event) => controlUp("more", event)}
                onMouseDrag={(event) => clicks.cancel("more", event)}
                onMouseOut={(event) => controlOut("more", event)}
              >
                <Show when={moreCount(props.totalChildren, props.visibleChildren) > 0}>
                  <text selectable={false} fg={props.accent}>Show {moreCount(props.totalChildren, props.visibleChildren)} more</text>
                </Show>
              </box>
            <box flexGrow={1} />
            <Show when={props.visibleChildren > BASELINE_CHILDREN}>
              <box
                onMouseDown={(event) => controlDown("less", event)}
                onMouseUp={(event) => controlUp("less", event)}
                onMouseDrag={(event) => clicks.cancel("less", event)}
                onMouseOut={(event) => controlOut("less", event)}
              ><text selectable={false} fg={props.muted}>Show less</text></box>
            </Show>
          </box>
        </box>
      </Show>
      <Show when={props.treeError}><text fg={COLORS.red}>Session list could not be loaded.</text></Show>
      <Show when={props.rpcError}><text fg="#f59e0b">Router status could not be updated.</text></Show>
      <Show when={props.toggleError}>
        <text fg="#f59e0b">Could not save routing preference; live routing may already have changed.</text>
      </Show>
    </box>
  );
}
