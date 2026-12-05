import { routingStorageKey } from "./persistence";

export interface AccountPreferences { readonly version: 1; readonly disabled: readonly string[] }
export interface AccountPreferencesStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: AccountPreferences): Promise<void>;
}
export const accountPreferencesKey = (location: { directory: string; workspaceID?: string }) =>
  routingStorageKey(location).replace(/^routing\/v1\//, "account-preferences/v1/");

function disabledIDs(raw: unknown): readonly string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).length !== 2 || !("version" in raw) || raw.version !== 1 ||
      !("disabled" in raw) || !Array.isArray(raw.disabled) ||
      raw.disabled.some((id) => typeof id !== "string" || !id) ||
      new Set(raw.disabled).size !== raw.disabled.length) {
    throw new Error("Saved account preferences are invalid or have an unsupported version.");
  }
  return [...raw.disabled].sort();
}

/** Separate versioned document; old routing/v1 and settings/v1 remain unchanged.
 * Same native-loader close-before-load serialization boundary; no cross-process CAS. */
export class AccountPreferencesPersistence {
  private hydrated = false;
  private closed = false;
  private desired = "[]";
  private failed = false;
  private tail: Promise<void> = Promise.resolve();
  private lastWrite: Promise<void> = Promise.resolve();
  constructor(private readonly storage: AccountPreferencesStorage, private readonly key: string) {}

  async hydrate(): Promise<readonly string[]> {
    if (this.closed || this.hydrated) throw new Error("Account preferences are not available for hydration.");
    let raw: unknown;
    try { raw = await this.storage.get(this.key); }
    catch { throw new Error("Account preferences could not be read."); }
    const disabled = raw === undefined ? [] : disabledIDs(raw);
    this.desired = JSON.stringify(disabled);
    this.hydrated = true;
    return disabled;
  }

  save(disabled: readonly string[]): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Account preferences are closed."));
    if (!this.hydrated) return Promise.reject(new Error("Account preferences have not been hydrated."));
    const ids = disabledIDs({ version: 1, disabled });
    const text = JSON.stringify(ids);
    if (text === this.desired) return this.lastWrite;
    this.desired = text;
    const write = this.tail.then(async () => {
      try { await this.storage.set(this.key, { version: 1, disabled: ids }); this.failed = false; }
      catch { this.failed = true; throw new Error("Account preferences could not be saved."); }
    });
    this.lastWrite = write;
    this.tail = write.catch(() => {});
    return write;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    if (this.failed) throw new Error("Account preferences could not be saved.");
  }
}
