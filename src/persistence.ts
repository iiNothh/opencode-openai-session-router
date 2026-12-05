import type { RoutingState } from "./router";

/** Only nonsecret identity/primary metadata and the round-robin cursor persist. */
export interface DurableRouting {
  readonly version: 1;
  readonly sessions: readonly {
    readonly sessionID: string;
    readonly accountID: string | null;
    readonly primary: boolean | null;
  }[];
  readonly cursor: RoutingState["cursor"];
}
export interface RoutingStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: DurableRouting): Promise<void>;
}

// Host storage already namespaces by plugin ID, but is global across Locations.
// Use the normalized public Location ref, not process IDs or a new identity.
export function routingStorageKey(location: { directory: string; workspaceID?: string }): string {
  return "routing/v1/" + encodeURIComponent(JSON.stringify([location.directory, location.workspaceID ?? null]));
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const keys = (value: Record<string, unknown>, expected: string[]) =>
  Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function decodeRouting(value: unknown): DurableRouting {
  const invalid = () => { throw new Error("Saved routing state is invalid or has an unsupported version."); };
  if (!record(value) || !keys(value, ["version", "sessions", "cursor"]) || value.version !== 1 ||
      !Array.isArray(value.sessions) || !record(value.cursor) ||
      !keys(value.cursor, ["nextAccountID", "order"]) || !Array.isArray(value.cursor.order)) return invalid();
  const { cursor, sessions } = value;
  const order = cursor.order as unknown[];
  if (order.some((entry) => !id(entry)) || new Set(order).size !== order.length ||
      !(cursor.nextAccountID === null || id(cursor.nextAccountID)) ||
      (cursor.nextAccountID !== null && !order.includes(cursor.nextAccountID))) return invalid();
  const seen = new Set<string>();
  for (const row of sessions) {
    if (!record(row) || !keys(row, ["sessionID", "accountID", "primary"]) || !id(row.sessionID) ||
        !(row.accountID === null || id(row.accountID)) ||
        !(row.primary === null || typeof row.primary === "boolean") || seen.has(row.sessionID)) return invalid();
    seen.add(row.sessionID);
  }
  // Whitelisted/validated JSON only; caller never retains unvalidated payloads.
  return structuredClone(value) as unknown as DurableRouting;
}

/**
 * One atomic KV document, serialized writes per Location activation. Native
 * v2.4.4 loader awaits old scope close before loading its replacement. close()
 * drains BEFORE runtime disposal; no late write survives that handoff.
 * Public storage has no CAS: independent processes for the SAME Location are
 * not fenced. Different Locations have different keys, not a global history.
 */
export class RoutingPersistence {
  private tail: Promise<void> = Promise.resolve();
  private saved: string | undefined;
  private closed = false;
  private hydrated = false;
  private failed = false;
  constructor(private readonly storage: RoutingStorage, private readonly key: string) {}

  async hydrate(): Promise<DurableRouting | undefined> {
    if (this.closed || this.hydrated) throw new Error("Routing storage is not available for hydration.");
    let raw: unknown;
    try { raw = await this.storage.get(this.key); }
    catch { throw new Error("Saved routing state could not be read."); }
    if (raw === undefined) { this.hydrated = true; return; }
    const state = decodeRouting(raw);
    this.saved = JSON.stringify(state);
    this.hydrated = true;
    return state;
  }

  save(state: DurableRouting): void {
    if (this.closed) return;
    if (!this.hydrated) throw new Error("Routing storage has not been hydrated.");
    const text = JSON.stringify(state);
    if (text === this.saved) return;
    this.saved = text;
    const snapshot = structuredClone(state);
    this.tail = this.tail.then(async () => {
      try { await this.storage.set(this.key, snapshot); }
      catch { this.failed = true; } // no credential/backend payload in errors
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    if (this.failed) throw new Error("Routing state could not be saved.");
  }
}
