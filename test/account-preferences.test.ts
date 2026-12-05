import { expect, test } from "bun:test";
import { AccountPreferencesPersistence, accountPreferencesKey, type AccountPreferencesStorage } from "../src/account-preferences";
import { routingStorageKey } from "../src/persistence";
import { settingsStorageKey } from "../src/settings";
import { storageFixture } from "./storage-fixture";

const location = { directory: "D:\\Projects\\OpenAI-Account-Manager" };
const key = accountPreferencesKey(location);

test("account preferences default ON, persist only disabled stable IDs and leave older documents unchanged", async () => {
  const disk = storageFixture();
  const port: AccountPreferencesStorage = { get: disk.port.get, set: async (key, value) => { disk.put(key, value); } };
  const routing = { version: 1, sessions: [{ sessionID: "s", accountID: "a", primary: true }],
    cursor: { nextAccountID: "b", order: ["a", "b"] } };
  try {
    disk.put(routingStorageKey(location), routing);
    disk.put(settingsStorageKey(location), { version: 1, enabled: false });
    const persistence = new AccountPreferencesPersistence(port, key);
    expect(await persistence.hydrate()).toEqual([]);
    await persistence.save(["b", "a"]);
    await persistence.close();
    disk.reopen();
    expect(disk.read(key)).toEqual({ version: 1, disabled: ["a", "b"] });
    const restored = new AccountPreferencesPersistence(port, key);
    expect(await restored.hydrate()).toEqual(["a", "b"]);
    expect(disk.read(routingStorageKey(location))).toEqual(routing);
    expect(disk.read(settingsStorageKey(location))).toEqual({ version: 1, enabled: false });
    expect(key).not.toBe(accountPreferencesKey({ ...location, workspaceID: "other" }));
    expect(key).not.toBe(accountPreferencesKey({ directory: "D:\\Other" }));
    await restored.save([]);
    await restored.close();
    expect(disk.read(key)).toEqual({ version: 1, disabled: [] });
  } finally { disk.cleanup(); }
});

test("bad preference/version/read never overwrites unread state or leaks payloads", async () => {
  const disk = storageFixture();
  let writes = 0;
  const port: AccountPreferencesStorage = { get: disk.port.get, set: async () => { writes++; } };
  try {
    for (const value of [
      null, [], false, { version: 2, disabled: [] }, { version: 1, disabled: "a" },
      { version: 1, disabled: ["a", "a"] }, { version: 1, disabled: [""] },
      { version: 1, disabled: [4] }, { version: 1, disabled: [], extra: "private-backend" },
    ]) {
      disk.put(key, value);
      const persistence = new AccountPreferencesPersistence(port, key);
      await expect(persistence.hydrate()).rejects.toThrow("invalid or have an unsupported version");
      await expect(persistence.save([])).rejects.toThrow("not been hydrated");
      await persistence.close();
      expect(disk.read(key)).toEqual(value);
    }
    const persistence = new AccountPreferencesPersistence({
      get: async () => { throw new Error("private-backend"); }, set: port.set,
    }, key);
    await expect(persistence.hydrate()).rejects.toThrow("Account preferences could not be read.");
    await persistence.close();
    expect(writes).toBe(0);
  } finally { disk.cleanup(); }
});

test("preference writes serialize/drain and cannot be delivered late by a closed activation", async () => {
  const disk = storageFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let active = 0, peak = 0;
  const port: AccountPreferencesStorage = {
    get: disk.port.get,
    set: async (key, value) => {
      active++; peak = Math.max(peak, active);
      await gate;
      disk.put(key, value);
      active--;
    },
  };
  const persistence = new AccountPreferencesPersistence(port, key);
  try {
    await persistence.hydrate();
    const saves = [persistence.save(["a"]), persistence.save(["a", "b"]), persistence.save(["b"])];
    let closed = false;
    const closing = persistence.close().then(() => { closed = true; });
    await Bun.sleep(5);
    expect(closed).toBe(false);
    expect(peak).toBe(1);
    release();
    await Promise.all(saves);
    await closing;
    expect(disk.read(key)).toEqual({ version: 1, disabled: ["b"] });
    await expect(persistence.save([])).rejects.toThrow("closed");
  } finally { release(); await persistence.close(); disk.cleanup(); }
});

test("failed preference save reaches caller and finalizer without secret/backend details", async () => {
  const persistence = new AccountPreferencesPersistence({
    get: async () => undefined,
    set: async () => { throw new Error("private-backend"); },
  }, key);
  await persistence.hydrate();
  await expect(persistence.save(["a"])).rejects.toThrow("Account preferences could not be saved.");
  await expect(persistence.close()).rejects.toThrow("Account preferences could not be saved.");
});
