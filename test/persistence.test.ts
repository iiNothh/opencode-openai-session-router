import { expect, test } from "bun:test";
import { RoutingPersistence, routingStorageKey, type DurableRouting } from "../src/persistence";
import { RouterRuntime } from "../src/runtime";
import { storageFixture } from "./storage-fixture";

const location = { directory: "D:\\Projects\\OpenAI-Account-Manager" };
const key = routingStorageKey(location);
const all = [{ id: "key", index: 0 }, { id: "a", index: 1 }, { id: "sharing", index: 2 }, { id: "b", index: 3 }, { id: "c", index: 4 }];
const pool = [all[1]!, all[3]!, all[4]!];
async function boot(port: ConstructorParameters<typeof RoutingPersistence>[0], storageKey = key, order = all) {
  const persistence = new RoutingPersistence(port, storageKey);
  const state = await persistence.hydrate();
  const runtime = new RouterRuntime();
  if (state) runtime.restore(state);
  runtime.setNativeOrder(order);
  const unsubscribe = runtime.subscribeDurable((next) => persistence.save(next));
  return {
    runtime, persistence,
    close: async () => {
      unsubscribe();
      runtime.stop();
      try { await persistence.close(); } finally { runtime.dispose(); }
    },
  };
}

test("file-backed identity/CAS/exhaustion/cursor state restores after DB reopen, never capabilities or failure state", async () => {
  const disk = storageFixture();
  let host: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    host = await boot(disk.port);
    const { runtime } = host;
    runtime.setAccounts(pool, all);
    runtime.setPrimaryProvider("s", true);
    const first = runtime.begin("s", "primary");
    const old = runtime.enter(first);
    const second = runtime.begin("s", "generate");
    const newer = runtime.enter(second);
    runtime.complete(newer, "b");
    runtime.complete(old, "c"); // stale CAS must not replace accepted alternate
    runtime.end(newer); runtime.end(old);
    expect(runtime.router.getAssignedAccount("s")).toBe("b");
    runtime.setPrimaryProvider("all-fail", true);
    const fail = runtime.begin("all-fail", "primary"); // RR next=b, not advanced by success
    const operation = runtime.enter(fail);
    operation.limited.add("b");
    runtime.retain(operation, { secret: "failure-must-not-persist" });
    runtime.end(operation);
    expect(runtime.router.getAssignedAccount("all-fail")).toBe("b");
    await host.close(); host = undefined;
    const raw = disk.read(key) as DurableRouting;
    expect(raw.sessions).toEqual([
      { sessionID: "all-fail", accountID: "b", primary: true },
      { sessionID: "s", accountID: "b", primary: true },
    ]);
    expect(raw.cursor.nextAccountID).toBe("c");
    expect(JSON.stringify(raw)).not.toMatch(/secret|failure|limited|handle|crypto|http|model|capability/);
    disk.reopen();
    host = await boot(disk.port, key, [all[4]!, all[0]!, { id: "b", index: 2 }, { id: "a", index: 3 }, { id: "sharing", index: 1 }]);
    expect(host.runtime.snapshot().assignments).toEqual([
      { sessionID: "all-fail", accountIndex: 2 }, { sessionID: "s", accountIndex: 2 },
    ]);
    expect(host.runtime.lookup(first.handle)).toBeUndefined();
    host.runtime.setAccounts([{ id: "c", index: 4 }, { id: "b", index: 2 }, { id: "a", index: 3 }],
      [{ id: "c", index: 4 }, { id: "key", index: 0 }, { id: "b", index: 2 }, { id: "a", index: 3 }, { id: "sharing", index: 1 }]);
    const next = host.runtime.begin("new-child", "primary");
    expect(next.routing.candidates).toEqual(["c", "b", "a"]); // persisted cursor survives reorder
    expect(next.limited.size).toBe(0);
  } finally { await host?.close(); disk.cleanup(); }
});

test("historical projection survives transient empty/family pools, removal is unknown until safe next-use allocation", async () => {
  const disk = storageFixture();
  let host: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    host = await boot(disk.port);
    const { runtime } = host;
    runtime.setAccounts(pool, all);
    runtime.setPrimaryProvider("child", true);
    runtime.begin("child", "primary"); // a
    runtime.setPrimaryProvider("foreign", false);
    runtime.begin("foreign", "title"); // b, never changes foreign primary
    runtime.setAccounts([], all);
    expect(runtime.snapshot().assignments).toEqual([
      { sessionID: "child", accountIndex: 1 }, { sessionID: "foreign", accountIndex: null },
    ]);
    runtime.setAccounts([all[2]!], all); // another family
    expect(runtime.router.getAssignedAccount("child")).toBe("a");
    expect(runtime.snapshot().assignments[0]?.accountIndex).toBe(1);
    await host.close(); host = undefined;
    disk.reopen();
    // a genuinely disappeared; new account at its old ordinal must NOT inherit.
    const removed = [{ id: "key", index: 0 }, { id: "new-account", index: 1 }, { id: "b", index: 2 }];
    host = await boot(disk.port, key, removed);
    expect(host.runtime.snapshot().assignments[0]?.accountIndex).toBeNull();
    expect(host.runtime.router.getAssignedAccount("child")).toBe("a");
    host.runtime.setAccounts([{ id: "b", index: 2 }], removed);
    expect(host.runtime.snapshot().assignments[0]?.accountIndex).toBeNull();
    const next = host.runtime.begin("child", "primary");
    expect(next.routing.candidates).toEqual(["b"]);
    expect(host.runtime.snapshot().assignments[0]?.accountIndex).toBe(2);
    expect(host.runtime.snapshot().assignments[1]?.accountIndex).toBeNull();
  } finally { await host?.close(); disk.cleanup(); }
});

test("location/workspace keys isolate documents; serialized close blocks late old-instance saves", async () => {
  const disk = storageFixture();
  const otherKey = routingStorageKey({ directory: location.directory, workspaceID: "different-workspace" });
  let host: Awaited<ReturnType<typeof boot>> | undefined, other: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    expect(key).not.toBe(otherKey);
    expect(key).not.toBe(routingStorageKey({ directory: "D:\\Other" }));
    host = await boot(disk.port);
    other = await boot(disk.port, otherKey);
    host.runtime.setAccounts(pool, all);
    host.runtime.setPrimaryProvider("parent", true);
    host.runtime.begin("parent", "primary");
    other.runtime.setPrimaryProvider("elsewhere", false);
    const oldWriter = host.persistence;
    const stale = host.runtime.durableSnapshot();
    await host.close(); host = undefined;
    await other.close(); other = undefined;
    disk.reopen();
    host = await boot(disk.port);
    host.runtime.removeSession("parent");
    await host.close(); host = undefined;
    const writes = disk.writes();
    oldWriter.save(stale); // public loader cannot have this late write after drained close
    expect(disk.writes()).toBe(writes);
    expect((disk.read(key) as DurableRouting).sessions).toEqual([]);
    expect((disk.read(otherKey) as DurableRouting).sessions).toEqual([
      { sessionID: "elsewhere", accountID: null, primary: false },
    ]);
  } finally { await host?.close(); await other?.close(); disk.cleanup(); }
});

test("malformed/version-unknown documents never guess identities or overwrite saved bytes; write failures surface", async () => {
  const disk = storageFixture();
  const base: DurableRouting = { version: 1, sessions: [], cursor: { nextAccountID: null, order: [] } };
  try {
    for (const invalid of [
      { ...base, version: 99 },
      { ...base, extra: "do-not-leak-payload" },
      { ...base, sessions: [{ sessionID: "s", accountID: "", primary: true }] },
      { ...base, sessions: [{ sessionID: "s", accountID: "a", primary: "openai" }] },
      { ...base, sessions: [{ sessionID: "s", accountID: "a", primary: true }, { sessionID: "s", accountID: "b", primary: true }] },
      { ...base, cursor: { nextAccountID: "missing", order: ["a"] } },
      { ...base, cursor: { nextAccountID: "a", order: ["a", "a"] } },
    ]) {
      disk.put(key, invalid);
      const persistence = new RoutingPersistence(disk.port, key);
      const writes = disk.writes();
      await expect(persistence.hydrate()).rejects.toThrow("invalid or has an unsupported version");
      expect(() => persistence.save(base)).toThrow("not been hydrated");
      await persistence.close();
      expect(disk.read(key)).toEqual(invalid);
      expect(disk.writes()).toBe(writes);
    }
    const persistence = new RoutingPersistence({
      get: async () => undefined,
      set: async () => { throw new Error("do-not-leak-backend"); },
    }, key);
    await persistence.hydrate();
    persistence.save(base);
    await expect(persistence.close()).rejects.toThrow("Routing state could not be saved.");
  } finally { disk.cleanup(); }
});
