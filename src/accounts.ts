import type { ConnectionInfo } from "@opencode/client";
import type { Credential } from "@opencode/schema/credential";
import { NoEnabledAccountsError, type RouterRuntime } from "./runtime";

export type OAuthFamily = "codex" | "token-sharing";
export function family(methodID: string): OAuthFamily | undefined {
  if (methodID === "chatgpt-browser" || methodID === "chatgpt-headless") return "codex";
  if (methodID === "chatgpt-token-sharing") return "token-sharing";
}
export const nativeBase = (value: OAuthFamily) =>
  value === "codex" ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1";
export interface NativeAccountPort {
  active(signal?: AbortSignal): Promise<ConnectionInfo | undefined>;
  connections(signal?: AbortSignal): Promise<readonly ConnectionInfo[]>;
  resolve(connection: ConnectionInfo, signal?: AbortSignal): Promise<Credential.Value | undefined>;
}

// v2.4.4 dialog-integration.tsx manageConnections: Connected accounts are
// label/id sorted, whereas integration.connections is active-first priority.
// filter() creates a copy: never reorder the native resolver's input array.
const nativeMenu = (connections: readonly ConnectionInfo[]) =>
  connections.filter((connection) => connection.type === "credential")
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));

/** Only identity/family metadata is retained; native resolution owns refresh. */
export class NativeAccounts {
  private connections = new Map<string, ConnectionInfo>();
  private families = new Map<string, OAuthFamily | undefined>();
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  constructor(private readonly port: NativeAccountPort, private readonly runtime: RouterRuntime) {}
  invalidate(): void { this.families.clear(); }

  /** Startup/idle display uses connection metadata, never OAuth resolution. */
  refreshMetadata(signal?: AbortSignal): Promise<void> {
    const next = this.tail.then(async () => {
      if (this.closed || signal?.aborted) return;
      const connections = await this.port.connections(signal);
      if (this.closed || signal?.aborted) return;
      const native = nativeMenu(connections);
      const ids = new Set(native.map(({ id }) => id));
      for (const id of this.families.keys()) if (!ids.has(id)) this.families.delete(id);
      // Do not insert unclassified entries or expose an incremental lookup.
      this.connections = new Map([...this.connections].filter(([id]) => ids.has(id)));
      this.runtime.setNativeOrder(native.map(({ id, label }, index) => ({ id, index, label })));
    });
    this.tail = next.catch(() => {});
    return next;
  }

  pool(signal?: AbortSignal): Promise<OAuthFamily | undefined> {
    const next = this.tail.then(async () => {
      if (this.closed || signal?.aborted) return;
      const active = await this.port.active(signal);
      if (this.closed || signal?.aborted) return;
      if (active?.type !== "credential" || active.method !== "oauth") return;
      const connections = await this.port.connections(signal);
      if (this.closed || signal?.aborted) return;
      const native = nativeMenu(connections);
      // FRESH metadata proves the empty policy without resolving any token.
      // A newly saved account defaults ON even if its metadata event is pending.
      // Keep key/foreign authentication bypass outside this OAuth-only gate.
      if (native.length && native.every(({ id }) => !this.runtime.accountEnabled(id))) {
        throw new NoEnabledAccountsError("all-disabled");
      }
      if (!native.length) throw new NoEnabledAccountsError("no-saved");
      if (active.status) return;
      const credential = await this.port.resolve(active, signal);
      if (this.closed || signal?.aborted) return;
      if (credential?.type !== "oauth") return;
      const selected = family(credential.methodID);
      if (!selected) return;
      this.families.set(active.id, selected);
      const identities = new Set(native.map(({ id }) => id));
      for (const id of this.families.keys()) if (!identities.has(id)) this.families.delete(id);
      const available: { id: string; index: number }[] = [];
      // Classification awaits native refresh. Existing exchanges must keep the
      // last COMPLETE published lookup throughout those awaits (and on abort).
      const nextConnections = new Map<string, ConnectionInfo>();
      for (const [index, connection] of native.entries()) {
        if (this.closed || signal?.aborted) return;
        if (connection.method !== "oauth" || connection.status) continue;
        nextConnections.set(connection.id, connection);
        // Disabled identities need no background classification/refresh. The
        // active credential alone still selects the native OAuth family; it is
        // never sent merely because OpenCode has selected it globally.
        if (!this.runtime.accountEnabled(connection.id) && !this.families.has(connection.id)) continue;
        if (!this.families.has(connection.id)) {
          try {
            const resolved = connection.id === active.id ? credential :
                await this.port.resolve(connection, signal);
            this.families.set(connection.id, resolved?.type === "oauth" ? family(resolved.methodID) : undefined);
          } catch { continue; }
        }
        if (this.families.get(connection.id) === selected) available.push({ id: connection.id, index });
      }
      if (this.closed || signal?.aborted) return;
      // No await between the corresponding lookup/pool publication. Install the
      // lookup first so synchronous runtime snapshot observers see the same set.
      this.connections = nextConnections;
      this.runtime.setAccounts(available, native.map(({ id, label }, index) => ({ id, index, label })));
      return selected;
    });
    this.tail = next.catch(() => {});
    return next;
  }

  async headers(id: string, selected: OAuthFamily, source: Headers, signal?: AbortSignal): Promise<Headers> {
    if (this.closed || signal?.aborted) throw new Error("Native account resolver closed or cancelled.");
    const connection = this.connections.get(id);
    if (!connection) throw new Error("Native account no longer available.");
    const credential = await this.port.resolve(connection, signal);
    if (this.closed || signal?.aborted) throw new Error("Native account resolver closed or cancelled.");
    if (credential?.type !== "oauth" || family(credential.methodID) !== selected) {
      throw new Error("Native account is no longer compatible.");
    }
    const headers = upstreamHeaders(source);
    headers.set("authorization", `Bearer ${credential.access}`);
    if (selected === "codex" && typeof credential.metadata?.accountID === "string") {
      headers.set("chatgpt-account-id", credential.metadata.accountID);
    }
    return headers;
  }
  stop(): void { this.closed = true; }
  dispose(): void { this.stop(); this.connections.clear(); this.families.clear(); }
}

export const LOCAL_AUTH = "x-opencode-local-router-auth";
/** Native nonsensitive headers/encoding survive; credentials and hop headers do not. */
export function upstreamHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  const connectionFields = new Set((headers.get("connection") ?? "").toLowerCase().split(",").map((value) => value.trim()));
  for (const key of [...headers.keys()]) {
    if (key.startsWith("x-opencode-local-") || key === "authorization" || key === "proxy-authorization" ||
        key === "chatgpt-account-id" || key === "cookie" || key === "x-api-key" || key === "api-key" || key === "host" || key === "origin" ||
        key === "connection" || key === "upgrade" || key === "content-length" ||
        key.startsWith("sec-websocket-") || key === "transfer-encoding" || key === "proxy-connection" ||
        key === "forwarded" || key.startsWith("x-forwarded-") || key === "x-real-ip" ||
        key === "te" || key === "trailer" || connectionFields.has(key)) headers.delete(key);
  }
  return headers;
}
