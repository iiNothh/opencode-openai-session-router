import { expect, test } from "bun:test";
import { SettingsPersistence, settingsStorageKey, type SettingsStorage } from "../src/settings";
import { routingStorageKey } from "../src/persistence";
import { storageFixture } from "./storage-fixture";

const location = { directory: "D:\\Projects\\OpenAI-Account-Manager" };
const key = settingsStorageKey(location);

test("settings default ON and persist separately by Location without changing strict v1 mappings", async () => {
  const disk = storageFixture();
  const writes: string[] = [];
  const port: SettingsStorage = {
    get: disk.port.get,
    set: async (key, value) => { writes.push(key); disk.put(key, value); },
  };
  try {
    const mapping = { version: 1, sessions: [], cursor: { nextAccountID: "a", order: ["a", "b"] } };
    disk.put(routingStorageKey(location), mapping);
    expect(key).not.toBe(routingStorageKey(location));
    expect(key).not.toBe(settingsStorageKey({ ...location, workspaceID: "other" }));
    expect(key).not.toBe(settingsStorageKey({ directory: "D:\\Other" }));
    const settings = new SettingsPersistence(port, key);
    expect(await settings.hydrate()).toBe(true);
    await settings.save(true);
    expect(writes).toEqual([]);
    await settings.save(false);
    await settings.close();
    disk.reopen();
    const restored = new SettingsPersistence(port, key);
    expect(await restored.hydrate()).toBe(false);
    expect(disk.read(routingStorageKey(location))).toEqual(mapping);
    const other = new SettingsPersistence(port, settingsStorageKey({ ...location, workspaceID: "other" }));
    expect(await other.hydrate()).toBe(true);
    await other.close();
    await restored.save(true);
    await restored.close();
    expect(disk.read(key)).toEqual({ version: 1, enabled: true });
  } finally { disk.cleanup(); }
});

test("invalid/version-unknown settings and read failure fail before writes without leaking payload", async () => {
  const disk = storageFixture();
  let writes = 0;
  const port: SettingsStorage = {
    get: disk.port.get,
    set: async (key, value) => { writes++; disk.put(key, value); },
  };
  try {
    for (const invalid of [
      false, null, [], { version: 2, enabled: false }, { version: 1, enabled: "off" },
      { version: 1 }, { version: 1, enabled: false, extra: "private-detail" },
    ]) {
      disk.put(key, invalid);
      const settings = new SettingsPersistence(port, key);
      await expect(settings.hydrate()).rejects.toThrow("invalid or have an unsupported version");
      await expect(settings.save(true)).rejects.toThrow("not been hydrated");
      await settings.close();
      expect(disk.read(key)).toEqual(invalid);
    }
    const failed = new SettingsPersistence({
      get: async () => { throw new Error("private-detail"); },
      set: port.set,
    }, key);
    await expect(failed.hydrate()).rejects.toThrow("Routing settings could not be read.");
    await failed.close();
    expect(writes).toBe(0);
  } finally { disk.cleanup(); }
});

test("queued toggle writes serialize and drain; old closed writer cannot overwrite replacement", async () => {
  const disk = storageFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let active = 0, peak = 0, writes = 0;
  const settings = new SettingsPersistence({
    get: disk.port.get,
    set: async (key, value) => {
      active++; peak = Math.max(active, peak);
      await gate;
      writes++; disk.put(key, value);
      active--;
    },
  }, key);
  try {
    await settings.hydrate();
    const changes = [settings.save(false), settings.save(true), settings.save(false)];
    let closed = false;
    const closing = settings.close().then(() => { closed = true; });
    await Bun.sleep(5);
    expect(closed).toBe(false);
    expect(peak).toBe(1);
    release();
    await Promise.all(changes);
    await closing;
    expect(writes).toBe(3);
    expect(peak).toBe(1);
    disk.reopen();
    const replacement = new SettingsPersistence({
      get: disk.port.get, set: async (key, value) => { disk.put(key, value); },
    }, key);
    expect(await replacement.hydrate()).toBe(false);
    await replacement.save(true);
    await replacement.close();
    await expect(settings.save(false)).rejects.toThrow("closed");
    expect(disk.read(key)).toEqual({ version: 1, enabled: true });
  } finally { release(); await settings.close(); disk.cleanup(); }
});

test("storage write failures reach toggle caller and finalizer without exposing backend errors", async () => {
  const settings = new SettingsPersistence({
    get: async () => undefined,
    set: async () => { throw new Error("private-backend-error"); },
  }, key);
  await settings.hydrate();
  await expect(settings.save(false)).rejects.toThrow("Routing settings could not be saved.");
  await expect(settings.save(false)).rejects.toThrow("Routing settings could not be saved.");
  await expect(settings.close()).rejects.toThrow("Routing settings could not be saved.");
});
