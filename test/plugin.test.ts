import { expect, test } from "bun:test";
import plugin from "../src/index";
import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Scope, Exit, Stream, Queue } from "effect";
import { LOCAL_AUTH } from "../src/accounts";
import type { AccountsSnapshot, RouterSnapshot } from "../src/panel-contract";
import { routingStorageKey, type RoutingStorage } from "../src/persistence";
import { storageFixture } from "./storage-fixture";
import { settingsStorageKey } from "../src/settings";
import { accountPreferencesKey } from "../src/account-preferences";

function context(providerPackage = "@opencode/ai/providers/openai", storage?: RoutingStorage) {
  const memory = new Map<string, unknown>();
  const port = storage ?? {
    get: async (key: string) => memory.get(key),
    set: async (key: string, value: unknown) => { memory.set(key, structuredClone(value)); },
  };
  const events = Effect.runSync(Queue.unbounded<any>());
  const hooks = new Map<string, (input: any) => Promise<void> | void>();
  const effects = new Map<string, (input: any) => Effect.Effect<void>>();
  const resolved: string[] = [], disposed: string[] = [];
  let active = "codex-a", base = "https://chatgpt.com/backend-api/codex", integration = "openai";
  const models: any[] = [
    { id: "native", providerID: "openai", type: "chat" },
    { id: "custom", providerID: "openai", type: "chat", package: "file:///custom.ts" },
    { id: "image", providerID: "openai", type: "image" },
  ];
  const connections = [
    { type: "credential", id: "key", method: "key", label: "00-private-key-label" },
    { type: "credential", id: "sharing", method: "oauth", label: "01-private-sharing-label" },
    { type: "credential", id: "codex-a", method: "oauth", label: "02-private-label-a" },
    { type: "credential", id: "codex-b", method: "oauth", label: "03-private-label-b" },
    { type: "env", name: "OPENAI_API_KEY" },
  ];
  let snapshot!: () => Promise<RouterSnapshot>;
  let setEnabled!: (enabled: boolean) => Promise<RouterSnapshot>;
  let accountsSnapshot!: () => Promise<AccountsSnapshot>;
  let setAccountEnabled!: (id: string, enabled: boolean) => Promise<AccountsSnapshot>;
  const changed: RouterSnapshot[] = [];
  const accountsChanged: AccountsSnapshot[] = [];
  let providerReads = 0, modelReads = 0;
  let activation = 0, transforms = 0;
  let hold = false, held = 0, interrupted = 0;
  let metadataFailure = false;
  let metadataReads = 0;
  let resolverGate: Promise<void> | undefined;
  const registration = (name: string) => Effect.acquireRelease(
    Effect.succeed({ dispose: Effect.sync(() => { disposed.push(name); }) }),
    () => Effect.sync(() => { disposed.push(name); }),
  );
  const ctx = {
    location: { directory: "D:\\Projects\\OpenAI-Account-Manager" },
    storage: {
      get: (key: string) => Effect.promise(() => port.get(key)),
      set: (key: string, value: any) => Effect.promise(() => port.set(key, value)),
    },
    provider: {
      get: () => Effect.sync(() => { providerReads++; return { data: { integrationID: integration, package: providerPackage, settings: { baseURL: base } } }; }),
      transform: () => { transforms++; throw new Error("Must not replace native provider"); },
    },
    model: {
      list: () => Effect.sync(() => { modelReads++; return { data: models }; }),
      transform: () => { transforms++; throw new Error("Must not replace native package"); },
    },
    integration: {
      get: () => Effect.sync(() => {
        metadataReads++;
        if (metadataFailure) throw new Error("Metadata unavailable.");
        return { data: { connections } };
      }),
      connection: {
        active: () => Effect.sync(() => connections.find((item) => item.id === active)),
        resolve: (connection: { id: string }) => Effect.suspend(() => {
          resolved.push(connection.id);
          if (hold) {
            held++;
            return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted++; })));
          }
          const credential = { type: "oauth", methodID: connection.id === "sharing" ? "chatgpt-token-sharing" : "chatgpt-headless",
            access: `fake-${connection.id}`, refresh: "fake", expires: 0, metadata: { accountID: connection.id } };
          if (resolverGate) {
            held++;
            return Effect.promise(() => resolverGate!).pipe(Effect.map(() => credential));
          }
          return Effect.succeed(credential);
        }),
      },
    },
    credential: { activate: () => Effect.sync(() => { activation++; }) },
    session: {
      hook: (name: string, callback: (input: any) => Effect.Effect<void>) => {
        effects.set(name, callback);
        hooks.set(name, (input) => Effect.runPromise(callback(input)));
        return registration(name);
      },
    },
    rpc: {
      register: (_definition: unknown, handlers: {
        snapshot(): Effect.Effect<RouterSnapshot>;
        setEnabled(input: { enabled: boolean }): Effect.Effect<RouterSnapshot>;
        accounts(): Effect.Effect<AccountsSnapshot>;
        setAccountEnabled(input: { id: string; enabled: boolean }): Effect.Effect<AccountsSnapshot>;
      }) =>
        registration("rpc").pipe(Effect.map((registered) => {
          snapshot = () => Effect.runPromise(handlers.snapshot());
          setEnabled = (enabled) => Effect.runPromise(handlers.setEnabled({ enabled }));
          accountsSnapshot = () => Effect.runPromise(handlers.accounts());
          setAccountEnabled = (id, enabled) => Effect.runPromise(handlers.setAccountEnabled({ id, enabled }));
          return { ...registered, events: { emit: (name: string, value: RouterSnapshot | AccountsSnapshot) => Effect.sync(() => {
            if (name === "changed") changed.push(structuredClone(value as RouterSnapshot));
            else if (name === "accountsChanged") accountsChanged.push(structuredClone(value as AccountsSnapshot));
          }) } };
        })),
    },
    event: {
      subscribe: () => Stream.fromQueue(events),
    },
  } as unknown as Plugin.Context;
  return { ctx, hooks, effects, models, connections, resolved, disposed, snapshot: () => snapshot(),
    setEnabled: (enabled: boolean) => setEnabled(enabled), changed,
    accountsSnapshot: () => accountsSnapshot(), accountsChanged,
    setAccountEnabled: (id: string, enabled: boolean) => setAccountEnabled(id, enabled),
    catalogReads: () => ({ provider: providerReads, model: modelReads }),
    rpcRegistered: () => typeof snapshot === "function",
    emit: (type: string, data: unknown) => Effect.runPromise(Queue.offer(events, { type, data })),
    start: async () => {
      const scope = await Effect.runPromise(Scope.make());
      try { await Effect.runPromise(plugin.effect(ctx).pipe(Effect.provideService(Scope.Scope, scope))); }
      catch (error) { await Effect.runPromise(Scope.close(scope, Exit.void)); throw error; }
      return () => Effect.runPromise(Scope.close(scope, Exit.void));
    },
    holdResolver: () => { hold = true; },
    pauseResolver: () => {
      let resume!: () => void;
      resolverGate = new Promise<void>((resolve) => { resume = resolve; });
      return resume;
    },
    failMetadata: (value = true) => { metadataFailure = value; },
    metadataReads: () => metadataReads,
    held: () => held, interrupted: () => interrupted,
    counts: () => ({ activation, transforms }), setActive: (id: string) => { active = id; },
    setBase: (value: string) => { base = value; }, setIntegration: (value: string) => { integration = value; } };
}

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await Bun.sleep(2); }
  throw new Error("Expected plugin state was not published.");
};

test("accounts RPC is metadata-only, defaults ON, retains full indices and validates stable IDs", async () => {
  const h = context();
  const cleanup = await h.start();
  try {
    const first = await h.accountsSnapshot();
    expect(first.instanceID).toBe((await h.snapshot()).instanceID);
    expect(first.accounts.map(({ id, index, enabled }) => [id, index, enabled])).toEqual([
      ["key", 0, true], ["sharing", 1, true], ["codex-a", 2, true], ["codex-b", 3, true],
    ]);
    expect(h.resolved).toEqual([]);
    expect(h.catalogReads()).toEqual({ provider: 0, model: 0 });
    expect(JSON.stringify(first)).not.toMatch(/fake-|refresh|expires|metadata|accountID|signing|capability/);
    const off = await h.setAccountEnabled("codex-a", false);
    expect(off.revision).toBe(first.revision + 1);
    expect(off.accounts[2]).toEqual({ id: "codex-a", index: 2, label: "02-private-label-a", enabled: false });
    await waitFor(async () => h.accountsChanged.at(-1)?.revision === off.revision);
    expect(h.accountsChanged.at(-1)).toEqual(off);
    expect(await h.setAccountEnabled("codex-a", false)).toEqual(off);
    await expect(h.setAccountEnabled("unknown", false)).rejects.toThrow("no longer available");
    expect(h.resolved).toEqual([]);
    h.connections.push({ type: "credential", id: "added", method: "key", label: "04-added" });
    await h.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => (await h.accountsSnapshot()).accounts.length === 5);
    expect((await h.accountsSnapshot()).accounts[4]).toEqual({ id: "added", index: 4, label: "04-added", enabled: true });
    const b = h.connections.find((row) => row.id === "codex-b")!;
    b.label = "00-before-key";
    await h.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => (await h.accountsSnapshot()).accounts[0]?.id === "codex-b");
    expect((await h.accountsSnapshot()).accounts.find(({ id }) => id === "codex-a")?.enabled).toBe(false);
    expect(h.resolved).toEqual([]);
  } finally { await cleanup(); }
});

test("disabled native-active account routes only to enabled compatible alternate; empty cases are owned English errors with command", async () => {
  const h = context();
  const cleanup = await h.start();
  const request = (sessionID: string) => ({
    sessionID, kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
  });
  try {
    await h.setAccountEnabled("codex-a", false); // native active remains a; never activate globally
    const first: any = request("one");
    await h.hooks.get("model.request")!(first);
    expect(first.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "one", accountIndex: 3 }]);
    await h.setAccountEnabled("codex-b", false); // key/sharing still ON, but incompatible
    const incompatible: any = request("incompatible");
    await expect(h.hooks.get("model.request")!(incompatible)).rejects.toThrow(
      "[opencode-openai-session-router] No enabled compatible OpenAI account");
    expect(incompatible.baseURL).toBeUndefined();
    for (const id of ["key", "sharing"]) await h.setAccountEnabled(id, false);
    (h.connections.find((row) => row.id === "codex-a") as any).status = { type: "signin" };
    const beforeAllOffResolution = h.resolved.length;
    const empty: any = request("empty");
    try {
      await h.hooks.get("model.request")!(empty);
      throw new Error("Expected empty policy failure.");
    } catch (error) {
      expect(String(error)).toContain("[opencode-openai-session-router]");
      expect(String(error)).toContain("All OpenAI accounts are disabled");
      expect(String(error)).toContain("/oai-router-accounts");
      expect(String(error)).not.toContain("sidebar");
      expect(String(error)).not.toContain("ACC");
    }
    expect(empty.baseURL).toBeUndefined();
    expect(empty.headers).toEqual({});
    expect(h.resolved).toHaveLength(beforeAllOffResolution); // no OAuth refresh either
    const staleWS: any = { ...first, url: first.baseURL.replace("http:", "ws:") + "/responses" };
    await expect(h.hooks.get("experimental.ws.handshake")!(staleWS)).rejects.toThrow("/oai-router-accounts");
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "one", accountIndex: 3 }]);
    const before = h.resolved.length;
    await h.setEnabled(false);
    const native: any = { ...request("native-off"), baseURL: "https://chatgpt.com/backend-api/codex",
      headers: { authorization: "Bearer selected-native" } };
    const original = structuredClone(native);
    await h.hooks.get("model.request")!(native);
    expect(native).toEqual(original);
    expect(h.resolved).toHaveLength(before);
    expect(h.counts().activation).toBe(0);
  } finally { await cleanup(); }
});

test("account OFF preference restores before RPC/admission with old mappings/settings intact and metadata reorder safe", async () => {
  const disk = storageFixture();
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const h = context("@opencode/ai/providers/openai", disk.port);
    const mapping = { version: 1, sessions: [{ sessionID: "old", accountID: "codex-a", primary: true }],
      cursor: { nextAccountID: "codex-b", order: ["codex-a", "codex-b"] } };
    disk.put(routingStorageKey(h.ctx.location), mapping);
    disk.put(settingsStorageKey(h.ctx.location), { version: 1, enabled: true });
    cleanup = await h.start();
    await h.setAccountEnabled("codex-a", false);
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "old", accountIndex: 2 }]);
    await cleanup(); cleanup = undefined;
    disk.reopen();
    const restored = context("@opencode/ai/providers/openai", disk.port);
    const a = restored.connections.find((row) => row.id === "codex-a")!;
    a.label = "00-before-key";
    cleanup = await restored.start();
    expect(restored.resolved).toEqual([]);
    expect((await restored.accountsSnapshot()).accounts[0]).toEqual({
      id: "codex-a", index: 0, label: "00-before-key", enabled: false,
    });
    expect((await restored.snapshot()).assignments).toEqual([{ sessionID: "old", accountIndex: 0 }]);
    expect(disk.read(routingStorageKey(h.ctx.location))).toEqual(mapping);
    expect(disk.read(settingsStorageKey(h.ctx.location))).toEqual({ version: 1, enabled: true });
    const next: any = { sessionID: "next", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {} };
    await restored.hooks.get("model.request")!(next);
    expect((await restored.snapshot()).assignments.find(({ sessionID }) => sessionID === "next")?.accountIndex).toBe(3);
    restored.connections.splice(restored.connections.indexOf(a), 1);
    await restored.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => !(await restored.accountsSnapshot()).accounts.some(({ id }) => id === "codex-a"));
    await expect(restored.setAccountEnabled("codex-a", true)).rejects.toThrow("no longer available");
    restored.connections.push(a);
    await restored.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => (await restored.accountsSnapshot()).accounts.some(({ id }) => id === "codex-a"));
    expect((await restored.accountsSnapshot()).accounts.find(({ id }) => id === "codex-a")?.enabled).toBe(false);
  } finally { await cleanup?.(); disk.cleanup(); }
});

test("account toggle during resolver await is honored at admission; all-OFF never silently hands back native auth", async () => {
  const h = context();
  const cleanup = await h.start();
  const resume = h.pauseResolver();
  try {
    const request: any = { sessionID: "raced", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {} };
    const pending = h.hooks.get("model.request")!(request);
    // Attach rejection ownership before releasing the controlled async operation.
    const result = Promise.resolve(pending).then(() => "admitted", (error) => String(error));
    await waitFor(async () => h.held() > 0);
    for (const row of (await h.accountsSnapshot()).accounts) await h.setAccountEnabled(row.id, false);
    resume();
    expect(await result).toContain("All OpenAI accounts are disabled");
    expect(request.baseURL).toBeUndefined();
    expect((await h.snapshot()).assignments).toEqual([]);
    await h.setAccountEnabled("codex-b", true);
    const next: any = { ...request, sessionID: "next" };
    await h.hooks.get("model.request")!(next);
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "next", accountIndex: 3 }]);
  } finally { resume(); await cleanup(); }
});

test("invalid persisted account preferences block all registrations; desired state survives failed save without false rollback", async () => {
  const disk = storageFixture();
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const invalid = context("@opencode/ai/providers/openai", disk.port);
    const key = accountPreferencesKey(invalid.ctx.location);
    disk.put(key, { version: 99, disabled: [] });
    await expect(invalid.start()).rejects.toThrow("Saved account preferences are invalid");
    expect(invalid.hooks.size).toBe(0);
    expect(invalid.rpcRegistered()).toBe(false);
    expect(disk.read(key)).toEqual({ version: 99, disabled: [] });
    disk.put(key, { version: 1, disabled: [] });
    const failed = context("@opencode/ai/providers/openai", {
      get: disk.port.get,
      set: async (target, value) => {
        if (target === key) throw new Error("private-backend");
        await disk.port.set(target, value);
      },
    });
    cleanup = await failed.start();
    await expect(failed.setAccountEnabled("codex-a", false)).rejects.toThrow("Account preferences could not be saved.");
    expect((await failed.accountsSnapshot()).accounts[2]?.enabled).toBe(false);
    await waitFor(async () => failed.accountsChanged.at(-1)?.accounts[2]?.enabled === false);
    expect(disk.read(key)).toEqual({ version: 1, disabled: [] }); // storage failed, not a pretend rollback
    await expect(cleanup()).rejects.toThrow("Account preferences could not be saved.");
    cleanup = undefined;
  } finally { await cleanup?.().catch(() => {}); disk.cleanup(); }
});

test("sidebar RPC toggles authoritative enabled/revision/events; OFF delegates untouched without catalog/resolve or history/cursor changes", async () => {
  const disk = storageFixture();
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const h = context("@opencode/ai/providers/openai", disk.port);
    cleanup = await h.start();
    expect((await h.snapshot()).enabled).toBe(true);
    await h.hooks.get("model.request")!({
      sessionID: "old", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    await waitFor(async () => (disk.read(routingStorageKey(h.ctx.location)) as any)?.sessions
      .some((row: any) => row.sessionID === "old" && row.primary === true));
    const state = await h.snapshot();
    const mapping = disk.read(routingStorageKey(h.ctx.location));
    const reads = h.catalogReads();
    const resolves = [...h.resolved];
    const off = await h.setEnabled(false);
    expect(off).toEqual({ ...state, enabled: false, revision: state.revision + 1 });
    await waitFor(async () => h.changed.at(-1)?.revision === off.revision);
    expect(h.changed.at(-1)).toEqual(off);
    expect(await h.setEnabled(false)).toEqual(off);
    for (const providerID of ["openai", "foreign"]) {
      const request = {
        sessionID: providerID === "openai" ? "old" : "untracked", kind: "primary",
        model: { providerID, id: "native" }, baseURL: "https://chatgpt.com/backend-api/codex",
        headers: { authorization: "Bearer native-selected", "chatgpt-account-id": "native-account", "custom-header": "keep" },
      };
      const original = structuredClone(request);
      await h.hooks.get("model.request")!(request);
      expect(request).toEqual(original);
      const http: any = { ...request, request: new Request(request.baseURL + "/responses", {
        method: "POST", headers: request.headers, body: '{"model":"native","input":[]}',
      }) };
      await h.hooks.get("http.request")!(http);
      expect(http.response).toBeUndefined(); // OpenCode's executor, not the relay
      expect(http.request.url).toBe(request.baseURL + "/responses");
      expect(http.request.headers.get("authorization")).toBe("Bearer native-selected");
    }
    expect(h.catalogReads()).toEqual(reads);
    expect(h.resolved).toEqual(resolves);
    expect(disk.read(routingStorageKey(h.ctx.location))).toEqual(mapping);
    expect(disk.read(settingsStorageKey(h.ctx.location))).toEqual({ version: 1, enabled: false });
    expect((await h.snapshot()).assignments).toEqual(state.assignments);
    const on = await h.setEnabled(true);
    expect(on).toEqual({ ...off, enabled: true, revision: off.revision + 1 });
    await h.hooks.get("model.request")!({
      sessionID: "next", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    expect((await h.snapshot()).assignments).toEqual([
      { sessionID: "next", accountIndex: 3 }, { sessionID: "old", accountIndex: 2 },
    ]);
  } finally { await cleanup?.(); disk.cleanup(); }
});

test("disable during pending pool prevents admission/bind and does not consume a round-robin assignment", async () => {
  const h = context();
  const cleanup = await h.start();
  const resume = h.pauseResolver();
  try {
    const request: any = { sessionID: "raced", kind: "primary", model: { providerID: "openai", id: "native" },
      headers: { authorization: "Bearer native-selected" } };
    const pending = h.hooks.get("model.request")!(request);
    await waitFor(async () => h.held() > 0);
    await h.setEnabled(false);
    resume();
    await pending;
    expect(request.baseURL).toBeUndefined();
    expect(request.headers).toEqual({ authorization: "Bearer native-selected" });
    expect((await h.snapshot()).assignments).toEqual([]);
    await h.setEnabled(true);
    const next: any = { sessionID: "first", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {} };
    await h.hooks.get("model.request")!(next);
    expect(next.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "first", accountIndex: 2 }]);
  } finally { resume(); await cleanup(); }
});

test("stored OFF hydrates before RPC/hooks, survives DB reopen, and leaves strict v1 history readable", async () => {
  const disk = storageFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const savedSettingsKey = settingsStorageKey({ directory: "D:\\Projects\\OpenAI-Account-Manager" });
    const h = context("@opencode/ai/providers/openai", {
      get: async (key) => {
        if (key === savedSettingsKey) await gate;
        return disk.port.get(key);
      },
      set: disk.port.set,
    });
    const mapping = { version: 1, sessions: [{ sessionID: "child", accountID: "codex-b", primary: true }],
      cursor: { nextAccountID: "codex-a", order: ["codex-a", "codex-b"] } };
    disk.put(routingStorageKey(h.ctx.location), mapping);
    disk.put(settingsStorageKey(h.ctx.location), { version: 1, enabled: false });
    const starting = h.start();
    await Bun.sleep(5);
    expect(h.rpcRegistered()).toBe(false);
    expect(h.hooks.size).toBe(0);
    release();
    cleanup = await starting;
    expect((await h.snapshot()).enabled).toBe(false);
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "child", accountIndex: 3 }]);
    await h.hooks.get("model.request")!({
      sessionID: "child", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    expect(h.resolved).toEqual([]);
    expect(h.catalogReads()).toEqual({ provider: 0, model: 0 });
    expect(disk.read(routingStorageKey(h.ctx.location))).toEqual(mapping);
    await cleanup(); cleanup = undefined;
    disk.reopen();
    const restored = context("@opencode/ai/providers/openai", disk.port);
    cleanup = await restored.start();
    expect((await restored.snapshot()).enabled).toBe(false);
    expect(restored.resolved).toEqual([]);
    await restored.setEnabled(true);
    await restored.hooks.get("model.request")!({
      sessionID: "new", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    expect((await restored.snapshot()).assignments).toEqual([
      { sessionID: "child", accountIndex: 3 }, { sessionID: "new", accountIndex: 2 },
    ]);
  } finally { release(); await cleanup?.(); disk.cleanup(); }
});

test("invalid saved settings fail before registrations without overwriting either document", async () => {
  const disk = storageFixture();
  try {
    const h = context("@opencode/ai/providers/openai", disk.port);
    const key = settingsStorageKey(h.ctx.location);
    disk.put(key, { version: 9, enabled: false });
    await expect(h.start()).rejects.toThrow("Saved routing settings are invalid");
    expect(h.rpcRegistered()).toBe(false);
    expect(h.hooks.size).toBe(0);
    expect(h.resolved).toEqual([]);
    expect(disk.read(key)).toEqual({ version: 9, enabled: false });
    expect(disk.read(routingStorageKey(h.ctx.location))).toBeUndefined();
  } finally { disk.cleanup(); }
});

test("plugin teardown drains a pending OFF save before replacement hydration and rejects late old toggles", async () => {
  const disk = storageFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const key = settingsStorageKey({ directory: "D:\\Projects\\OpenAI-Account-Manager" });
    const old = context("@opencode/ai/providers/openai", {
      get: disk.port.get,
      set: async (target, value) => {
        if (target === key) await gate;
        await disk.port.set(target, value);
      },
    });
    cleanup = await old.start();
    const off = old.setEnabled(false);
    await waitFor(async () => !(await old.snapshot()).enabled);
    let closed = false;
    const closing = cleanup().then(() => { closed = true; });
    cleanup = undefined;
    await Bun.sleep(5);
    expect(closed).toBe(false);
    release();
    expect((await off).enabled).toBe(false);
    await closing;
    disk.reopen();
    const replacement = context("@opencode/ai/providers/openai", disk.port);
    cleanup = await replacement.start();
    expect((await replacement.snapshot()).enabled).toBe(false);
    expect(replacement.resolved).toEqual([]);
    await expect(old.setEnabled(true)).rejects.toThrow("Routing runtime is closed.");
    expect(disk.read(key)).toEqual({ version: 1, enabled: false });
  } finally { release(); await cleanup?.(); disk.cleanup(); }
});

test("already-admitted HTTP/WS capability and owned429 retry control remain valid while OFF (synthetic upstream only)", async () => {
  for (const status of [200, 429]) {
    const originalFetch = globalThis.fetch;
    const captures: Headers[] = [];
    let cleanup: (() => Promise<void>) | undefined;
    const h = context();
    try {
      globalThis.fetch = (async (url: any, init: any) => {
        expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");
        const headers = new Headers(init.headers);
        captures.push(headers);
        expect([...headers.keys()].some((key) => key.startsWith("x-opencode-local-"))).toBe(false);
        return new Response(status === 429 ? '{"error":{"code":"rate_limit_exceeded","message":"synthetic throttle"}}' : "synthetic native response",
          { status, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      cleanup = await h.start(); // relay captures the synthetic executor; no provider IO
      globalThis.fetch = originalFetch;
      const model = { providerID: "openai", id: "native" };
      const prepared: any = { sessionID: "admitted", kind: "primary", model, headers: {} };
      await h.hooks.get("model.request")!(prepared);
      const off = await h.setEnabled(false);
      const ws: any = { ...prepared, url: prepared.baseURL.replace("http:", "ws:") + "/responses" };
      await h.hooks.get("experimental.ws.handshake")!(ws);
      expect(ws.headers[LOCAL_AUTH]).toBeDefined();
      const event: any = { ...prepared, request: new Request(prepared.baseURL + "/responses", {
        method: "POST", headers: prepared.headers, body: '{"model":"synthetic","input":[]}',
      }) };
      await h.hooks.get("http.request")!(event);
      expect(event.response.status).toBe(status);
      const body = await event.response.text();
      expect(captures).toHaveLength(status === 429 ? 2 : 1);
      if (status === 429) {
        const retry: any = { sessionID: prepared.sessionID, model, error: { response: { body } }, decision: { retry: true } };
        await h.hooks.get("retry")!(retry);
        expect(retry.decision).toEqual({ retry: false });
        const unrelated: any = { ...retry, error: { response: { body: "unowned429" } }, decision: { retry: true } };
        await h.hooks.get("retry")!(unrelated);
        expect(unrelated.decision).toEqual({ retry: true });
      } else expect(body).toBe("synthetic native response");
      expect((await h.snapshot()).assignments).toEqual(off.assignments);
      expect((await h.snapshot()).enabled).toBe(false);
    } finally { globalThis.fetch = originalFetch; await cleanup?.(); }
  }
});

test("public storage restores completed children before RPC without calls/resolves; metadata-only idle changes preserve identities", async () => {
  const disk = storageFixture();
  let cleanup: (() => Promise<void>) | undefined;
  const request = (sessionID: string, kind = "primary", providerID = "openai") => ({
    sessionID, kind, model: { providerID, id: "native" }, headers: {},
  });
  try {
    const old = context("@opencode/ai/providers/openai/responses", disk.port);
    cleanup = await old.start();
    for (const id of ["parent", "child", "nested"]) await old.hooks.get("model.request")!(request(id));
    await old.hooks.get("model.request")!(request("foreign", "primary", "anthropic"));
    await old.hooks.get("model.request")!(request("foreign", "title"));
    expect((await old.snapshot()).assignments).toEqual([
      { sessionID: "child", accountIndex: 3 }, { sessionID: "foreign", accountIndex: null },
      { sessionID: "nested", accountIndex: 2 }, { sessionID: "parent", accountIndex: 2 },
    ]);
    await cleanup(); cleanup = undefined;
    const key = routingStorageKey(old.ctx.location);
    const saved = JSON.stringify(disk.read(key));
    expect(saved).toContain('"accountID":"codex-b"');
    expect(saved).not.toMatch(/fake-|refresh|expires|access|private-label|local-router|aborts|capability|retry/i);
    disk.reopen(); // bytes from the real SQLite file, not a retained JS map
    const fresh = context("@opencode/ai/providers/openai/responses", disk.port);
    const [nativeKey, sharing, a, b, env] = fresh.connections;
    fresh.connections.splice(0, fresh.connections.length, b!, nativeKey!, sharing!, a!, env!);
    cleanup = await fresh.start();
    expect(fresh.resolved).toEqual([]); // startup projection never refreshes credentials
    expect((await fresh.snapshot()).assignments).toEqual([
      { sessionID: "child", accountIndex: 3 }, { sessionID: "foreign", accountIndex: null },
      { sessionID: "nested", accountIndex: 2 }, { sessionID: "parent", accountIndex: 2 },
    ]);
    await fresh.hooks.get("model.request")!(request("new"));
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "new")?.accountIndex).toBe(2); // persisted next=a

    // Another family's eligible pool must not erase completed Codex history.
    fresh.setActive("sharing");
    fresh.setBase("https://api.openai.com/v1");
    await fresh.hooks.get("model.request")!(request("sharing-session"));
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "parent")?.accountIndex).toBe(2);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "child")?.accountIndex).toBe(3);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "sharing-session")?.accountIndex).toBe(1);

    const resolves = fresh.resolved.length;
    const reads = fresh.metadataReads();
    fresh.failMetadata();
    await fresh.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => fresh.metadataReads() > reads);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "parent")?.accountIndex).toBe(2);
    fresh.failMetadata(false); // failed event must not terminate later subscriptions
    fresh.connections.splice(0, fresh.connections.length, nativeKey!, a!, sharing!, b!, env!);
    const beforeReorder = fresh.metadataReads();
    await fresh.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => fresh.metadataReads() > beforeReorder);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "child")?.accountIndex).toBe(3);
    expect(fresh.resolved).toHaveLength(resolves); // idle update is metadata only
    // Signin-status changes do not erase the historical association/index.
    const beforeStatus = fresh.metadataReads();
    (a as any).status = "signin";
    await fresh.emit("credential.updated", { integrationID: "openai" });
    await waitFor(async () => fresh.metadataReads() > beforeStatus);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "parent")?.accountIndex).toBe(2);
    fresh.connections.splice(fresh.connections.indexOf(a!), 1); // genuinely removed
    await fresh.emit("integration.updated", { integrationID: "openai" });
    await waitFor(async () => (await fresh.snapshot()).assignments.find((row) => row.sessionID === "parent")?.accountIndex === null);
    expect((await fresh.snapshot()).assignments.find((row) => row.sessionID === "child")?.accountIndex).toBe(2);
    expect(fresh.resolved).toHaveLength(resolves);
    await fresh.emit("session.deleted", { sessionID: "child" });
    await waitFor(async () => !(await fresh.snapshot()).assignments.some((row) => row.sessionID === "child"));
    await cleanup(); cleanup = undefined;
    disk.reopen();
    const restored = context("@opencode/ai/providers/openai/responses", disk.port);
    cleanup = await restored.start();
    expect(restored.resolved).toEqual([]);
    expect((await restored.snapshot()).assignments.some((row) => row.sessionID === "child")).toBe(false);
    expect((await restored.snapshot()).assignments.find((row) => row.sessionID === "foreign")?.accountIndex).toBeNull();
    expect((await restored.snapshot()).assignments.find((row) => row.sessionID === "parent")?.accountIndex).toBe(2); // identity returns, not old index
  } finally { await cleanup?.(); disk.cleanup(); }
});

test("pending hydration is a barrier before hook/RPC admission and native metadata reads", async () => {
  const disk = storageFixture();
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const h = context("@opencode/ai/providers/openai", {
      get: async (key) => { await gate; return disk.port.get(key); },
      set: disk.port.set,
    });
    disk.put(routingStorageKey(h.ctx.location), {
      version: 1, sessions: [{ sessionID: "old-child", accountID: "codex-b", primary: true }],
      cursor: { nextAccountID: "codex-a", order: ["codex-a", "codex-b"] },
    });
    const starting = h.start();
    await Bun.sleep(5);
    expect(h.hooks.size).toBe(0);
    expect(h.rpcRegistered()).toBe(false);
    expect(h.metadataReads()).toBe(0);
    expect(h.resolved).toEqual([]);
    unblock();
    cleanup = await starting;
    expect((await h.snapshot()).assignments).toEqual([{ sessionID: "old-child", accountIndex: 3 }]);
    expect(h.resolved).toEqual([]);
    expect(disk.writes()).toBe(0); // projecting a stored identity is not a mapping mutation
  } finally { unblock(); await cleanup?.(); disk.cleanup(); }
});

test("storage/metadata hydration failures do not register hooks/RPC or overwrite unread/unsupported state", async () => {
  const disk = storageFixture();
  try {
    for (const failure of ["version", "storage", "metadata"] as const) {
      const fixture = context("@opencode/ai/providers/openai", failure === "storage" ? {
        get: async () => { throw new Error("sensitive backend detail"); },
        set: disk.port.set,
      } : disk.port);
      const key = routingStorageKey(fixture.ctx.location);
      disk.put(key, failure === "metadata" ?
        { version: 1, sessions: [{ sessionID: "old", accountID: "codex-b", primary: true }], cursor: { nextAccountID: "codex-a", order: ["codex-a", "codex-b"] } } :
        { version: 99, secret: "do-not-log-this-payload" });
      const before = disk.read(key);
      const writes = disk.writes();
      if (failure === "metadata") fixture.failMetadata();
      await expect(fixture.start()).rejects.toThrow(failure === "storage" ? "could not be read" :
        failure === "version" ? "unsupported version" : "Metadata unavailable");
      expect(fixture.hooks.size).toBe(0);
      expect(fixture.resolved).toEqual([]);
      expect(disk.writes()).toBe(writes);
      expect(disk.read(key)).toEqual(before);
    }
  } finally { disk.cleanup(); }
});

test("scope close drains serialized desired state before replacement hydration, never saves disposed empty runtime", async () => {
  const disk = storageFixture();
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let writing = 0, peak = 0, began = false, closed = false;
  const port: RoutingStorage = {
    get: disk.port.get,
    set: async (key, value) => {
      writing++; peak = Math.max(peak, writing); began = true;
      await gate;
      await disk.port.set(key, value);
      writing--;
    },
  };
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const old = context("@opencode/ai/providers/openai", port);
    cleanup = await old.start();
    for (const sessionID of ["parent", "child"]) await old.hooks.get("model.request")!({
      sessionID, kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    expect(began).toBe(true);
    const closing = cleanup().then(() => { closed = true; });
    cleanup = undefined;
    await Bun.sleep(5);
    expect(closed).toBe(false);
    expect(peak).toBe(1);
    unblock();
    await closing;
    disk.reopen();
    const replacement = context("@opencode/ai/providers/openai", disk.port);
    cleanup = await replacement.start(); // native loader orders close before load
    expect(replacement.resolved).toEqual([]);
    expect((await replacement.snapshot()).assignments).toEqual([
      { sessionID: "child", accountIndex: 3 }, { sessionID: "parent", accountIndex: 2 },
    ]);
    expect(peak).toBe(1);
    const resolved = old.resolved.length;
    await old.hooks.get("model.request")!({
      sessionID: "late-old-callback", kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
    });
    expect(old.resolved).toHaveLength(resolved);
    expect((await replacement.snapshot()).assignments).toHaveLength(2);
  } finally { unblock(); await cleanup?.(); disk.cleanup(); }
});

test("real menu order differs from active-first API; sequential/concurrent stable-ID RR and stored cursor survive reload", async () => {
  const disk = storageFixture();
  let cleanup: (() => Promise<void>) | undefined;
  const nativeContext = () => {
    const h = context("@opencode/ai/providers/openai/responses", disk.port);
    const labels: Record<string, string> = { "codex-a": "OAuth", "codex-b": "OpenAI", sharing: "OpenAI 2", key: "zz-key" };
    for (const row of h.connections) if (row.id) row.label = labels[row.id]!;
    const priority = (id: string) => {
      h.setActive(id);
      const selected = h.connections.find((row) => row.id === id)!;
      h.connections.splice(0, h.connections.length, selected, ...h.connections.filter((row) => row !== selected));
    };
    priority("codex-b"); // active account is NOT the canonical first account
    return { ...h, priority };
  };
  const request = (sessionID: string) => ({
    sessionID, kind: "primary", model: { providerID: "openai", id: "native" }, headers: {},
  });
  try {
    const h = nativeContext();
    cleanup = await h.start();
    for (const id of ["s1", "s2", "s3"]) {
      h.priority(id === "s2" ? "codex-a" : "codex-b");
      await h.hooks.get("model.request")!(request(id));
    }
    await Promise.all(["c1", "c2", "c3", "c4"].map((id) => h.hooks.get("model.request")!(request(id))));
    expect((await h.snapshot()).assignments).toEqual([
      { sessionID: "c1", accountIndex: 1 }, { sessionID: "c2", accountIndex: 0 },
      { sessionID: "c3", accountIndex: 1 }, { sessionID: "c4", accountIndex: 0 },
      { sessionID: "s1", accountIndex: 0 }, { sessionID: "s2", accountIndex: 1 }, { sessionID: "s3", accountIndex: 0 },
    ]);
    const before = await h.snapshot();
    for (const active of ["codex-a", "codex-b", "sharing", "codex-a"]) {
      const reads = h.metadataReads();
      h.priority(active);
      await h.emit("credential.switched", { integrationID: "openai" });
      await waitFor(async () => h.metadataReads() > reads);
      expect((await h.snapshot()).assignments).toEqual(before.assignments);
    }
    await cleanup(); cleanup = undefined;
    const key = routingStorageKey(h.ctx.location);
    const state = disk.read(key) as { sessions: { sessionID: string; accountID: string }[]; cursor: { nextAccountID: string } };
    expect(state.sessions.map(({ accountID }) => accountID)).toEqual([
      "codex-b", "codex-a", "codex-b", "codex-a", "codex-a", "codex-b", "codex-a",
    ]);
    expect(state.cursor.nextAccountID).toBe("codex-b"); // begin/enter don't allocate twice
    disk.reopen();
    const restored = nativeContext();
    restored.priority("codex-a");
    cleanup = await restored.start();
    expect(restored.resolved).toEqual([]);
    expect((await restored.snapshot()).assignments).toEqual(before.assignments);
    await restored.hooks.get("model.request")!(request("after-reload"));
    expect((await restored.snapshot()).assignments.find((row) => row.sessionID === "after-reload")?.accountIndex).toBe(1);
    // A genuine token-sharing request has ONE compatible account; don't force
    // visually alternating Codex IDs across an incompatible credential family.
    restored.priority("sharing");
    restored.setBase("https://api.openai.com/v1");
    await restored.hooks.get("model.request")!(request("sharing-one"));
    await restored.hooks.get("model.request")!(request("sharing-two"));
    const snapshot = await restored.snapshot();
    expect(snapshot.assignments.find((row) => row.sessionID === "sharing-one")?.accountIndex).toBe(2);
    expect(snapshot.assignments.find((row) => row.sessionID === "sharing-two")?.accountIndex).toBe(2);
    expect(snapshot.assignments.find((row) => row.sessionID === "s2")?.accountIndex).toBe(1);
  } finally { await cleanup?.(); disk.cleanup(); }
});

for (const nativePackage of ["@opencode/ai/providers/openai", "@opencode/ai/providers/openai/responses"]) {
test(`server keeps ${nativePackage}; lazy nativeOAuth compatible pool uses FULL credential indices`, async () => {
  const h = context(nativePackage);
  // Actual installed metadata has the Responses package at BOTH levels.
  h.models[0].package = nativePackage;
  const cleanup = await h.start();
  try {
    expect(h.resolved).toEqual([]);
    for (const sessionID of ["parent", "child", "nested"]) {
      const event = { sessionID, agent: "agent", kind: "primary", model: { providerID: "openai", id: "native", variant: "high" },
        headers: { authorization: "Bearer active-private" } as Record<string, string> };
      await h.hooks.get("model.request")!(event);
      expect((event as { baseURL?: string }).baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/op\//);
      expect(event.headers.authorization).toBeUndefined();
      expect(event.headers[LOCAL_AUTH]).toBeDefined();
    }
    expect(h.counts()).toEqual({ activation: 0, transforms: 0 });
    expect(h.models[0].package).toBe(nativePackage);
    expect(h.models[1].package).toBe("file:///custom.ts");
    expect(h.resolved).not.toContain("key");
    expect(h.resolved).not.toContain("OPENAI_API_KEY");
    expect(h.resolved).toContain("sharing"); // nativeOAuth classification only
    const state = await h.snapshot();
    expect(state.assignments).toEqual([
      { sessionID: "child", accountIndex: 3 }, { sessionID: "nested", accountIndex: 2 }, { sessionID: "parent", accountIndex: 2 },
    ]);
    expect(JSON.stringify(state)).not.toMatch(/fake-|codex|private-label|sharing/);
  } finally { await cleanup?.(); }
  expect(h.disposed).toHaveLength(5);
});
}

test("exact native package allowlist rejects custom/compatible/suffixed packages at either metadata level", async () => {
  for (const foreignPackage of [
    "file:///custom.ts",
    "@opencode/ai/providers/openai-compatible",
    "@opencode/ai/providers/openai-compatible/responses",
    "@opencode/ai/providers/openai/responses/custom",
    "@opencode/ai/providers/openai/custom",
  ]) {
    for (const overrideModel of [false, true]) {
      const h = context(overrideModel ? "@opencode/ai/providers/openai/responses" : foreignPackage);
      if (overrideModel) h.models[0].package = foreignPackage;
      const cleanup = await h.start();
      try {
        const request: any = { sessionID: "s", kind: "primary",
          model: { providerID: "openai", id: "native" }, headers: { "x-opencode-local-stray": "remove" } };
        await h.hooks.get("model.request")!(request);
        expect(request.baseURL).toBeUndefined();
        expect(request.headers).toEqual({});
        expect(h.resolved).toEqual([]);
        expect((await h.snapshot()).assignments[0]?.accountIndex).toBeNull();
      } finally { await cleanup(); }
    }
  }
});

test("transport hooks replace active credentials locally and rotate EVERY handshake nonce, stable fallback capability", async () => {
  const h = context();
  const cleanup = await h.start();
  try {
    const request: any = { sessionID: "child", kind: "compaction", agent: "agent",
      model: { providerID: "openai", id: "native", variant: "high" }, headers: {} };
    await h.hooks.get("model.request")!(request);
    const first: any = { ...request, url: request.baseURL.replace("http:", "ws:") + "/responses",
      headers: { ...request.headers, authorization: "Bearer overwritten-by-native-auth", "chatgpt-account-id": "stale" } };
    const second = { ...first, headers: { ...first.headers } };
    await h.hooks.get("experimental.ws.handshake")!(first);
    await h.hooks.get("experimental.ws.handshake")!(second);
    expect(first.url).toBe(second.url);
    expect(first.headers["x-opencode-local-affinity"]).not.toBe(second.headers["x-opencode-local-affinity"]);
    expect(first.headers[LOCAL_AUTH]).toBe(second.headers[LOCAL_AUTH]);
    expect(first.headers.authorization).toBeUndefined();
    expect(first.headers["chatgpt-account-id"]).toBeUndefined();
    const fallback: any = { ...request, request: new Request(request.baseURL + "/responses", {
      method: "POST", headers: { ...request.headers, authorization: "Bearer active-native" }, body: "{}",
    }) };
    await h.hooks.get("http.request")!(fallback);
    expect(fallback.response).toBeInstanceOf(Response); // no native HTTP executor hop
    expect(fallback.response.status).toBe(409); // intentionally noncanonical "{}" fixture, NO upstream IO
    expect(fallback.request.headers.has("authorization")).toBe(false);
    expect(fallback.request.headers.get(LOCAL_AUTH)).toBe(first.headers[LOCAL_AUTH]);
    expect(fallback.request.headers.has("x-opencode-local-affinity")).toBe(false);
  } finally { await cleanup?.(); }
});

test("foreign provider/integration/package/key/endpoint bypass never resolves unrelated credentials; UI foreign primary null", async () => {
  const h = context();
  const cleanup = await h.start();
  const make = (providerID = "openai", id = "native", kind = "primary") => ({
    sessionID: "s", model: { providerID, id }, kind, headers: { "x-opencode-local-stray": "remove" } as Record<string, string>,
  });
  try {
    for (const request of [make("anthropic", "claude"), make("openai", "custom"), make("openai", "image")]) {
      await h.hooks.get("model.request")!(request);
      expect(request.headers).toEqual({});
    }
    h.setIntegration("foreign");
    await h.hooks.get("model.request")!(make());
    h.setIntegration("openai");
    h.setBase("https://custom.invalid/v1");
    await h.hooks.get("model.request")!(make());
    expect(h.resolved).toEqual([]);
    h.setBase("https://chatgpt.com/backend-api/codex");
    h.setActive("key");
    await h.hooks.get("model.request")!(make());
    expect(h.resolved).toEqual([]);
    h.setActive("codex-a");
    await h.hooks.get("model.request")!(make());
    expect((await h.snapshot()).assignments[0]?.accountIndex).toBe(2);
    await h.hooks.get("model.request")!(make("anthropic", "claude"));
    await h.hooks.get("model.request")!(make("openai", "native", "title"));
    expect((await h.snapshot()).assignments[0]?.accountIndex).toBeNull();
    await h.hooks.get("model.request")!(make());
    expect((await h.snapshot()).assignments[0]?.accountIndex).toBe(2);
  } finally { await cleanup?.(); }
});

test("custom transport override cannot carry local auth/affinity to another origin; context tamper fails locally", async () => {
  const h = context();
  const cleanup = await h.start();
  try {
    const request: any = { sessionID: "s", model: { providerID: "openai", id: "native", variant: "high" }, kind: "primary", headers: {} };
    await h.hooks.get("model.request")!(request);
    const redirected: any = { ...request, request: new Request("https://custom.invalid/responses", {
      method: "POST", headers: { ...request.headers, authorization: "Bearer active-private" }, body: "{}",
    }) };
    await expect(h.hooks.get("http.request")!(redirected)).rejects.toThrow("destination changed");
    expect(redirected.request.headers.has(LOCAL_AUTH)).toBe(false);
    expect(redirected.request.headers.has("authorization")).toBe(false);
    const mismatch = { ...request, model: { ...request.model, variant: "low" },
      request: new Request(request.baseURL + "/responses", { method: "POST", headers: request.headers, body: "{}" }) };
    await expect(h.hooks.get("http.request")!(mismatch)).rejects.toThrow("context mismatch");
    const foreign: any = { sessionID: "parent", kind: "primary", model: { providerID: "anthropic", id: "claude" },
      request: new Request("https://foreign.invalid/messages", { headers: { "x-opencode-local-stray": "private" } }) };
    await h.hooks.get("http.request")!(foreign);
    expect(foreign.request.headers.has("x-opencode-local-stray")).toBe(false);
  } finally { await cleanup?.(); }
});

test("DIRECT public Effect HTTP hook carries invocation abort before Response; inert Request.signal is not relied on", async () => {
  const h = context();
  const cleanup = await h.start();
  try {
    const modelRequest: any = { sessionID: "auxiliary", model: { providerID: "openai", id: "native" }, kind: "generate", headers: {} };
    await h.hooks.get("model.request")!(modelRequest);
    h.holdResolver(); // blocks selected credential resolution BEFORE any upstream fetch/socket
    const event: any = { ...modelRequest, request: new Request(modelRequest.baseURL + "/responses", {
      method: "POST", headers: modelRequest.headers, body: '{"model":"gpt-5","input":[]}',
    }) };
    const abort = new AbortController();
    const operation = Effect.runPromise(h.effects.get("http.request")!(event), { signal: abort.signal });
    for (let i = 0; i < 100 && h.held() === 0; i++) await Bun.sleep(2);
    expect(h.held()).toBe(1);
    expect(event.request.signal.aborted).toBe(false); // native toWeb source gap
    abort.abort();
    await expect(operation).rejects.toBeDefined();
    for (let i = 0; i < 100 && h.interrupted() === 0; i++) await Bun.sleep(2);
    expect(h.interrupted()).toBe(1);
    expect(event.response).toBeUndefined(); // late promise cannot assign Response
    expect(event.request.signal.aborted).toBe(false);
    const later: any = { ...modelRequest, request: new Request(modelRequest.baseURL + "/responses", {
      method: "POST", headers: modelRequest.headers, body: '{"model":"gpt-5","input":[]}',
    }) };
    await h.hooks.get("http.request")!(later);
    expect(later.response.status).toBe(409); // cancellation latches; no resolver/provider restart
    expect(h.held()).toBe(1);
  } finally { await cleanup?.(); }
});
