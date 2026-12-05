import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { LOCAL_AUTH, NativeAccounts } from "../src/accounts";
import { RouterRuntime } from "../src/runtime";

function fixture(actualMenu = false) {
  const runtime = new RouterRuntime();
  const connections = [
    { type: "credential", id: "key", method: "key", label: actualMenu ? "zz-key" : "00-private" },
    { type: "credential", id: "sharing", method: "oauth", label: actualMenu ? "OpenAI 2" : "01-private" },
    { type: "credential", id: "a", method: "oauth", label: actualMenu ? "OAuth" : "02-private" },
    { type: "credential", id: "b", method: "oauth", label: actualMenu ? "OpenAI" : "04-private" },
    { type: "env", name: "OPENAI_API_KEY" },
  ];
  let active = "a", count = 0, activate = 0, failB = false, movedB = false;
  let blockedNew: { promise: Promise<void>; started(): void } | undefined;
  const resolves: string[] = [];
  const context = {
    integration: {
      get: async () => ({ data: { connections } }),
      connection: {
        active: async () => connections.find((item) => item.id === active),
        resolve: async (connection: { id: string }) => {
          resolves.push(connection.id);
          if (connection.id === "new" && blockedNew) {
            blockedNew.started();
            await blockedNew.promise;
          }
          if (failB && connection.id === "b") throw new Error("Transient native refresh problem");
          return { type: "oauth",
            methodID: connection.id === "sharing" || (connection.id === "b" && movedB) ? "chatgpt-token-sharing" : "chatgpt-headless",
            access: `synthetic-${connection.id}-${++count}`, refresh: "not-persisted", expires: 0,
            metadata: connection.id === "b" ? {} : { accountID: `account-${connection.id}`, clientID: "not-account-id" } };
        },
      },
    },
    credential: { activate: async () => { activate++; } },
  } as unknown as Plugin.Context;
  const accounts = new NativeAccounts({
    active: () => context.integration.connection.active("openai"),
    connections: () => context.integration.get({ integrationID: "openai" }).then(({ data }) => data.connections),
    resolve: (connection) => context.integration.connection.resolve(connection),
  }, runtime);
  return { accounts, runtime, connections, resolves, activation: () => activate,
    priority: (id: string) => {
      active = id;
      const selected = connections.find((row) => row.id === id)!;
      connections.splice(0, connections.length, selected, ...connections.filter((row) => row !== selected));
    },
    active: (id: string) => { active = id; }, failB: (value: boolean) => { failB = value; },
    moveB: () => { movedB = true; },
    blockNewAccount: () => {
      let release!: () => void, started!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      const began = new Promise<void>((resolve) => { started = resolve; });
      blockedNew = { promise, started };
      // Classify this NEW entry before reaching the previously published backup.
      connections.splice(3, 0, { type: "credential", id: "new", method: "oauth", label: "03-private" });
      return { began, release };
    } };
}

test("native compatible pool uses full credential order; selected resolution refreshes each attempt without activate", async () => {
  const f = fixture();
  expect(await f.accounts.pool()).toBe("codex");
  f.runtime.setPrimaryProvider("parent", true);
  f.runtime.begin("parent", "primary");
  f.runtime.setPrimaryProvider("child", true);
  f.runtime.begin("child", "primary");
  expect(f.runtime.snapshot().assignments).toEqual([
    { sessionID: "child", accountIndex: 3 }, { sessionID: "parent", accountIndex: 2 },
  ]);
  expect(f.resolves).not.toContain("key");
  expect(f.resolves).not.toContain("OPENAI_API_KEY");
  const source = new Headers({
    authorization: "Bearer active-should-never-survive", "chatgpt-account-id": "stale",
    [LOCAL_AUTH]: "private", "x-opencode-local-affinity": "private",
    cookie: "active-cookie", "x-api-key": "active-key", "proxy-authorization": "proxy-secret",
    forwarded: "host=untrusted", "x-forwarded-host": "untrusted", connection: "x-hop", "x-hop": "remove",
    originator: "opencode", "openai-beta": "native-beta", "x-codex-beta-features": "remote_compaction_v2",
    "session-id": "affinity", "thread-id": "session", "x-client-request-id": "session", "content-encoding": "zstd",
  });
  const first = await f.accounts.headers("b", "codex", source);
  const second = await f.accounts.headers("b", "codex", source);
  expect(first.get("authorization")).toStartWith("Bearer synthetic-b-");
  expect(first.get("authorization")).not.toBe(second.get("authorization"));
  for (const name of ["chatgpt-account-id", LOCAL_AUTH, "x-opencode-local-affinity", "cookie", "x-api-key",
    "proxy-authorization", "forwarded", "x-forwarded-host", "x-hop", "connection"]) {
    expect(first.has(name)).toBe(false);
  }
  for (const name of ["originator", "openai-beta", "x-codex-beta-features", "session-id", "thread-id", "x-client-request-id", "content-encoding"]) {
    expect(first.get(name)).toBe(source.get(name));
  }
  expect(source.get("authorization")).toBe("Bearer active-should-never-survive");
  expect(f.activation()).toBe(0);
  f.accounts.dispose();
  f.runtime.dispose();
});

test("family changes are revalidated per send; token sharing cannot inherit Codex account header", async () => {
  const f = fixture();
  await f.accounts.pool();
  f.moveB();
  await expect(f.accounts.headers("b", "codex", new Headers())).rejects.toThrow("compatible");
  f.active("sharing");
  f.accounts.invalidate();
  expect(await f.accounts.pool()).toBe("token-sharing");
  const headers = await f.accounts.headers("sharing", "token-sharing", new Headers({
    "chatgpt-account-id": "stale-codex", "thread-id": "session", "x-client-request-id": "session",
  }));
  expect(headers.has("chatgpt-account-id")).toBe(false);
  expect(headers.get("thread-id")).toBe("session");
  expect(headers.get("x-client-request-id")).toBe("session");
  expect(f.activation()).toBe(0);
  f.accounts.dispose();
  expect(await f.accounts.pool()).toBeUndefined();
  await expect(f.accounts.headers("sharing", "token-sharing", new Headers())).rejects.toThrow("closed");
  f.runtime.dispose();
});

test("inactive transient resolver failure is not a cross-request blacklist", async () => {
  const f = fixture();
  f.failB(true);
  await f.accounts.pool();
  expect(f.runtime.router.getCandidates("one")).toEqual(["a"]);
  f.failB(false);
  await f.accounts.pool();
  expect(f.runtime.router.getCandidates("two")).toEqual(["a", "b"]);
  f.accounts.dispose();
  f.runtime.dispose();
});

test("all-OFF guard uses fresh metadata: newly saved compatible account defaults ON before metadata event", async () => {
  const f = fixture();
  try {
    await f.accounts.refreshMetadata();
    for (const { id } of f.runtime.accountsSnapshot().accounts) f.runtime.setAccountEnabled(id, false);
    const before = f.resolves.length;
    await expect(f.accounts.pool()).rejects.toThrow("All OpenAI accounts are disabled");
    expect(f.resolves).toHaveLength(before);
    f.connections.push({ type: "credential", id: "new-enabled", method: "oauth", label: "05-new" });
    // No refreshMetadata/event; the next genuine request must still discover it.
    expect(await f.accounts.pool()).toBe("codex");
    expect(f.runtime.begin("new", "primary").routing.candidates).toEqual(["new-enabled"]);
    expect(f.runtime.accountsSnapshot().accounts.find(({ id }) => id === "new-enabled")?.enabled).toBe(true);
  } finally { f.accounts.dispose(); f.runtime.dispose(); }
});

test("active-first API priority never changes native label-sorted indices, sticky IDs or cursor", async () => {
  const f = fixture(true);
  try {
    f.priority("b"); // API first=OpenAI, menu first=OAuth
    const priority = f.connections.map((row) => row.id ?? row.name);
    await f.accounts.refreshMetadata();
    expect(f.resolves).toEqual([]);
    await f.accounts.pool();
    for (const id of ["parent", "child"]) {
      f.runtime.setPrimaryProvider(id, true);
      f.runtime.begin(id, "primary");
    }
    const saved = f.runtime.durableSnapshot();
    expect(saved.sessions.map(({ accountID }) => accountID)).toEqual(["b", "a"]); // sorted session names
    expect(f.runtime.snapshot().assignments).toEqual([
      { sessionID: "child", accountIndex: 1 }, { sessionID: "parent", accountIndex: 0 },
    ]);
    expect(f.connections.map((row) => row.id ?? row.name)).toEqual(priority); // never sorts port array in place
    for (const id of ["a", "b", "sharing", "a"]) {
      f.priority(id);
      const order = f.connections.map((row) => row.id ?? row.name);
      await f.accounts.refreshMetadata();
      // Idle projection alone does not classify/resolve; pool follows on demand.
      if (id !== "sharing") await f.accounts.pool();
      expect(f.runtime.durableSnapshot()).toEqual(saved);
      expect(f.runtime.snapshot().assignments).toEqual([
        { sessionID: "child", accountIndex: 1 }, { sessionID: "parent", accountIndex: 0 },
      ]);
      expect(f.connections.map((row) => row.id ?? row.name)).toEqual(order);
    }
  } finally { f.accounts.dispose(); f.runtime.dispose(); }
});

test("native menu label/id ties, rename/add/remove and incompatible family slots project current positions only", async () => {
  const f = fixture(true);
  const assigned = (session: string) => f.runtime.snapshot().assignments.find((row) => row.sessionID === session)?.accountIndex;
  try {
    await f.accounts.pool();
    for (const id of ["parent", "child"]) {
      f.runtime.setPrimaryProvider(id, true);
      f.runtime.begin(id, "primary");
    }
    const a = f.connections.find((row) => row.id === "a")!;
    const b = f.connections.find((row) => row.id === "b")!;
    const sharing = f.connections.find((row) => row.id === "sharing")!;
    sharing.label = "OAuth Z"; // menu foreign-family slot between the two Codex accounts
    await f.accounts.refreshMetadata();
    expect(assigned("parent")).toBe(0);
    expect(assigned("child")).toBe(2);
    await f.accounts.pool();
    expect(f.runtime.router.getCandidates("child")).toEqual(["b", "a"]);
    const cursor = f.runtime.durableSnapshot().cursor.nextAccountID;
    a.label = b.label = "Same label";
    f.priority("b");
    await f.accounts.refreshMetadata();
    expect(assigned("parent")).toBe(1); // sharing sorts first, then tied a before b
    expect(assigned("child")).toBe(2);
    expect(f.runtime.durableSnapshot().cursor.nextAccountID).toBe(cursor);
    const added = { type: "credential", id: "another-key", method: "key", label: "Aardvark" };
    f.connections.push(added);
    await f.accounts.refreshMetadata();
    expect(assigned("parent")).toBe(2);
    expect(assigned("child")).toBe(3);
    f.connections.splice(f.connections.indexOf(b), 1);
    await f.accounts.refreshMetadata();
    expect(assigned("child")).toBeNull(); // no old-index inheritance
    expect(f.runtime.router.getAssignedAccount("child")).toBe("b");
    expect(f.runtime.router.getAssignedAccount("parent")).toBe("a");
    expect(f.resolves).not.toContain("key");
    expect(f.resolves).not.toContain("another-key");
  } finally { f.accounts.dispose(); f.runtime.dispose(); }
});

for (const abortUpdate of [false, true]) {
  test(`pool classification keeps published backup/pool complete across await (${abortUpdate ? "aborted" : "successful"} update)`, async () => {
    const f = fixture();
    await f.accounts.pool();
    const call = f.runtime.begin("existing", "primary");
    const operation = f.runtime.enter(call);
    const gate = f.blockNewAccount();
    const abort = new AbortController();
    let update: Promise<unknown> | undefined;
    try {
      f.accounts.invalidate();
      update = f.accounts.pool(abort.signal);
      await gate.began;
      // Existing executing request receives429 and selects its ORIGINAL backup
      // while another request is paused classifying a new account.
      expect(operation.routing.candidates).toEqual(["a", "b"]);
      expect(f.runtime.router.getCandidates("existing")).toEqual(["a", "b"]);
      expect((await f.accounts.headers("b", "codex", new Headers())).get("authorization"))
        .toStartWith("Bearer synthetic-b-");
      await expect(f.accounts.headers("new", "codex", new Headers())).rejects.toThrow("no longer available");
      if (abortUpdate) abort.abort();
      gate.release();
      expect(await update).toBe(abortUpdate ? undefined : "codex");
      expect((await f.accounts.headers("b", "codex", new Headers())).get("authorization"))
        .toStartWith("Bearer synthetic-b-");
      if (abortUpdate) {
        expect(f.runtime.router.getCandidates("existing")).toEqual(["a", "b"]);
        await expect(f.accounts.headers("new", "codex", new Headers())).rejects.toThrow("no longer available");
      } else {
        expect(f.runtime.router.getCandidates("existing")).toEqual(["a", "new", "b"]);
        expect((await f.accounts.headers("new", "codex", new Headers())).get("authorization"))
          .toStartWith("Bearer synthetic-new-");
      }
      expect(call.inFlight).toBe(1);
      expect(operation.routing.candidates).toEqual(["a", "b"]); // bounded old exchange snapshot
    } finally {
      gate.release();
      await update;
      f.runtime.end(operation);
      f.accounts.dispose();
      f.runtime.dispose();
    }
  });
}
