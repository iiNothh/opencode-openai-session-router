import { routingStorageKey } from "./persistence";

export interface RoutingSettings { readonly version: 1; readonly enabled: boolean }
export interface SettingsStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: RoutingSettings): Promise<void>;
}

/** Separate document: existing strict routing/v1 mapping bytes/schema stay valid. */
export const settingsStorageKey = (location: { directory: string; workspaceID?: string }) =>
  routingStorageKey(location).replace(/^routing\/v1\//, "settings/v1/");

/**
 * Same Location/native-loader boundary as RoutingPersistence: one atomic KV
 * value, ordered writes, drained close before replacement hydration. No public
 * storage CAS exists; independent same-Location processes are not fenced.
 */
export class SettingsPersistence {
  private hydrated = false;
  private closed = false;
  private desired = true;
  private failed = false;
  private tail: Promise<void> = Promise.resolve();
  private lastWrite: Promise<void> = Promise.resolve();
  constructor(private readonly storage: SettingsStorage, private readonly key: string) {}

  async hydrate(): Promise<boolean> {
    if (this.closed || this.hydrated) throw new Error("Routing settings are not available for hydration.");
    let raw: unknown;
    try { raw = await this.storage.get(this.key); }
    catch { throw new Error("Routing settings could not be read."); }
    if (raw !== undefined) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
          Object.keys(raw).length !== 2 || !("version" in raw) || raw.version !== 1 ||
          !("enabled" in raw) || typeof raw.enabled !== "boolean") {
        throw new Error("Saved routing settings are invalid or have an unsupported version.");
      }
      this.desired = raw.enabled;
    }
    this.hydrated = true;
    return this.desired;
  }

  save(enabled: boolean): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Routing settings are closed."));
    if (!this.hydrated) return Promise.reject(new Error("Routing settings have not been hydrated."));
    if (enabled === this.desired) return this.lastWrite;
    this.desired = enabled;
    const write = this.tail.then(async () => {
      try {
        await this.storage.set(this.key, { version: 1, enabled });
        this.failed = false;
      } catch {
        this.failed = true;
        throw new Error("Routing settings could not be saved.");
      }
    });
    this.lastWrite = write;
    this.tail = write.catch(() => {}); // caller sees failure; subsequent desired writes still serialize
    return write;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    if (this.failed) throw new Error("Routing settings could not be saved.");
  }
}
