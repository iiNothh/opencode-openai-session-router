import type { Context } from "@opencode/plugin/tui/context";
import type { ScrollBoxRenderable } from "@opentui/core";
import { createSignal, For, onCleanup, Show } from "solid-js";
import { createPrimaryClickHandler, acceptAccountUpdate, acceptAccountsSnapshot, initialAccountsEpochState } from "./sidebar-model";
import type { AccountsEpochState } from "./sidebar-model";
import type { AccountsSnapshot } from "./panel-contract";
import { RouterRpc } from "./rpc";
import { resolveHoverBackground } from "./sidebar-colors";

const GREEN = "#168a58";
const RED = "#bd4650";
const WHITE = "#ffffff";
const MAX_VISIBLE_ACCOUNTS = 12;

let activeMenuClose: (() => void) | undefined;
let menuGeneration = 0;

export function openAccountsMenu(
  context: Context,
  directory: string,
  locationIsCurrent: () => boolean = () => true,
): () => void {
  activeMenuClose?.();
  const generation = ++menuGeneration;
  let open = true;
  const isCurrent = () => open && menuGeneration === generation && locationIsCurrent();
  const close = () => {
    if (!open) return;
    open = false;
    if (activeMenuClose === close) {
      activeMenuClose = undefined;
      context.ui.dialog.clear();
    }
  };
  activeMenuClose = close;
  context.ui.dialog.show(
    () => <AccountsMenu context={context} directory={directory} isCurrent={isCurrent} />,
    () => {
      open = false;
      if (activeMenuClose === close) activeMenuClose = undefined;
    },
  );
  context.ui.dialog.set({ size: "medium", centered: true });
  return close;
}

interface AccountsMenuProps {
  readonly context: Context;
  readonly directory: string;
  readonly isCurrent: () => boolean;
}

export function AccountsMenu(props: AccountsMenuProps) {
  const hoverBackground = resolveHoverBackground(props.context.theme);
  const [epoch, setEpoch] = createSignal<AccountsEpochState>(initialAccountsEpochState());
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal(false);
  const [saveError, setSaveError] = createSignal(false);
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set());
  const [hoveredID, setHoveredID] = createSignal<string>();
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  let accountList: ScrollBoxRenderable | undefined;
  const clickHandler = createPrimaryClickHandler((id) => {
    if (id === "close") props.context.ui.dialog.clear();
    else toggle(id.slice("account:".length));
  });
  const accounts = () => epoch().snapshot?.accounts ?? [];
  const selectedAccountID = () => accounts()[selectedIndex()]?.id;
  const moveSelection = (direction: number) => {
    const count = accounts().length;
    if (!count) return;
    const index = Math.max(0, Math.min(count - 1, selectedIndex() + direction));
    setSelectedIndex(index);
    const account = accounts()[index];
    if (account) accountList?.scrollChildIntoView(`account-menu-${account.id}`);
  };

  const rpc = props.context.client.rpc(RouterRpc);
  let requestID = 0;
  const fetchAccounts = () => {
    const currentRequest = ++requestID;
    const before = epoch().snapshot;
    setLoading(true);
    void rpc.accounts({}, { location: { directory: props.directory } }).then((snapshot) => {
      if (!props.isCurrent() || currentRequest !== requestID) return;
      setEpoch((state) => acceptAccountUpdate(state, snapshot, before));
      setLoadError(false);
    }).catch(() => {
      if (!props.isCurrent() || currentRequest !== requestID) return;
      setLoadError(true);
    }).finally(() => {
      if (props.isCurrent() && currentRequest === requestID) setLoading(false);
    });
  };
  const off = rpc.events.on("accountsChanged", (event) => {
    if (!props.isCurrent()) return;
    const eventLocation = event.location;
    if (eventLocation?.directory !== props.directory) return;
    setEpoch((state) => acceptAccountsSnapshot(state, event.data));
    setLoading(false);
    setLoadError(false);
  });
  props.context.keymap.layer(() => ({
    mode: "global",
    target: () => accountList,
    commands: [
      { bind: "down", run: () => moveSelection(1) },
      { bind: "up", run: () => moveSelection(-1) },
      { bind: "enter", run: () => {
        const account = accounts()[selectedIndex()];
        if (account) toggle(account.id);
      } },
      { bind: "space", run: () => {
        const account = accounts()[selectedIndex()];
        if (account) toggle(account.id);
      } },
      { bind: "escape", run: () => props.context.ui.dialog.clear() },
    ],
  }));
  fetchAccounts();
  onCleanup(() => {
    requestID++;
    off();
    clickHandler.clear();
  });

  function toggle(id: string) {
    const account = accounts().find((item) => item.id === id);
    if (!account || pending().has(id) || !props.isCurrent()) return;
    const base = epoch().snapshot;
    if (!base) return;
    setSaveError(false);
    setPending((current) => new Set(current).add(id));
    void rpc.setAccountEnabled(
      { id, enabled: !account.enabled },
      { location: { directory: props.directory } },
    ).then((snapshot) => {
      if (!props.isCurrent()) return;
      setEpoch((state) => acceptAccountUpdate(state, snapshot, base));
      setSaveError(false);
    }).catch(() => {
      if (props.isCurrent()) setSaveError(true);
    }).finally(() => {
      if (props.isCurrent()) {
        setPending((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    });
  }

  const buttonDown = (id: string, event: Parameters<typeof clickHandler.down>[1]) => clickHandler.down(id, event);
  const buttonUp = (id: string, event: Parameters<typeof clickHandler.up>[1]) => clickHandler.up(id, event);

  return (
    <box flexDirection="column" padding={1} width="100%">
      <text fg="#ffffff">OpenAI accounts</text>
      <text fg="#8993a4">Toggle routing for individual accounts</text>
      <Show when={loading() && !epoch().snapshot}>
        <text fg="#8993a4">Loading accounts…</text>
      </Show>
      <Show when={loadError() && !epoch().snapshot}>
        <text fg={RED}>Could not load account routing preferences. Try /oai-router-accounts again.</text>
      </Show>
      <Show when={epoch().snapshot && accounts().length === 0}>
        <text fg="#8993a4">No OpenAI accounts are available.</text>
      </Show>
      <Show when={epoch().snapshot && accounts().length > 0}>
        <scrollbox
          ref={accountList}
          height={Math.min(MAX_VISIBLE_ACCOUNTS, Math.max(1, accounts().length))}
          scrollY
          flexGrow={1}
          focused
        >
          <For each={accounts()}>{(account) => {
            const target = `account:${account.id}`;
            onCleanup(() => clickHandler.invalidate(target));
            const busy = () => pending().has(account.id);
            return (
              <box
                id={`account-menu-${account.id}`}
                flexDirection="row"
                justifyContent="space-between"
                backgroundColor={hoveredID() === account.id || selectedAccountID() === account.id ? hoverBackground : undefined}
                onMouseOver={() => {
                  setHoveredID(account.id);
                  setSelectedIndex(accounts().findIndex((item) => item.id === account.id));
                }}
                onMouseOut={(event) => {
                  const node = event.currentTarget;
                  const inside = !!node &&
                    event.x >= node.screenX && event.x < node.screenX + node.width &&
                    event.y >= node.screenY && event.y < node.screenY + node.height;
                  if (!inside) {
                    setHoveredID(undefined);
                  }
                }}
              >
                <text flexGrow={1} minWidth={0} wrapMode="none" truncate fg="#ffffff">
                  {account.index}  {account.label}
                </text>
                <box
                  backgroundColor={account.enabled ? GREEN : RED}
                  paddingLeft={1}
                  paddingRight={1}
                  onMouseDown={(event) => buttonDown(target, event)}
                  onMouseUp={(event) => buttonUp(target, event)}
                  onMouseDrag={(event) => clickHandler.cancel(target, event)}
                  onMouseOut={(event) => {
                    const node = event.currentTarget;
                    if (!node || event.x < node.screenX || event.x >= node.screenX + node.width ||
                      event.y < node.screenY || event.y >= node.screenY + node.height) {
                      clickHandler.cancel(target, event);
                    }
                  }}
                >
                  <text selectable={false} fg={WHITE}>{busy() ? "WAIT…" : account.enabled ? "ON" : "OFF"}</text>
                </box>
              </box>
            );
          }}</For>
        </scrollbox>
      </Show>
      <Show when={loadError() && epoch().snapshot}>
        <text fg="#f59e0b">Could not refresh account routing preferences.</text>
      </Show>
      <Show when={saveError()}>
        <text fg="#f59e0b">Could not save account routing preference.</text>
      </Show>
      <box flexDirection="row" justifyContent="space-between" paddingTop={1}>
        <text fg="#8993a4">Scroll to view all accounts</text>
        <box
          onMouseDown={(event) => buttonDown("close", event)}
          onMouseUp={(event) => buttonUp("close", event)}
          onMouseDrag={(event) => clickHandler.cancel("close", event)}
        >
          <text selectable={false} fg="#54b8d4">Close · Esc</text>
        </box>
      </box>
    </box>
  );
}
