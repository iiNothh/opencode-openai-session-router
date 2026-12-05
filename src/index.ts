import { Plugin, Integration, Provider } from "@opencode/plugin/effect";
import { Effect, Stream, type Scope } from "effect";
import { randomBytes } from "node:crypto";
import { LOCAL_AUTH, NativeAccounts, nativeBase } from "./accounts";
import { RouterRuntime } from "./runtime";
import { RouterRpc } from "./rpc";
import { SessionRelay } from "./relay";
import { RoutingPersistence, routingStorageKey } from "./persistence";
import { SettingsPersistence, settingsStorageKey } from "./settings";
import { AccountPreferencesPersistence, accountPreferencesKey } from "./account-preferences";

// The public Responses entrypoint re-exports the native root model factory.
// Exact identities only: compatible/custom routes must not enter OAuth routing.
const NATIVE_PACKAGES = new Set([
  "@opencode/ai/providers/openai",
  "@opencode/ai/providers/openai/responses",
]);
function privateHeaders(input: Headers): Headers {
  const headers = new Headers(input);
  for (const key of [...headers.keys()]) if (key.startsWith("x-opencode-local-")) headers.delete(key);
  return headers;
}
function withHeaders(request: Request, headers: Headers): Request {
  const copy = new Request(request);
  // Empty Headers in Bun's Request(input,{headers}) can inherit source headers.
  for (const key of [...copy.headers.keys()]) copy.headers.delete(key);
  for (const [key, value] of headers) copy.headers.set(key, value);
  return copy;
}

export default Plugin.define({
  id: "opencode-openai-session-router",
  effect: (context) => Effect.gen(function* () {
    let runtime: RouterRuntime | undefined, accounts: NativeAccounts | undefined, relay: SessionRelay | undefined;
    let closed = false;
    let unsubscribe = () => {};
    let unsubscribeDurable = () => {};
    let unsubscribeAccounts = () => {};
    let persistence: RoutingPersistence | undefined;
    let settings: SettingsPersistence | undefined;
    let preferences: AccountPreferencesPersistence | undefined;
    let emitTail = Promise.resolve();
    const close = async () => {
      if (closed) return;
      closed = true; // stop admission before cancellation/cleanup
      unsubscribe();
      unsubscribeDurable();
      unsubscribeAccounts();
      accounts?.stop();
      runtime?.stop();
      // Public loader awaits this finalizer before the replacement hydrates.
      // Drain desired saved state BEFORE clearing any live runtime values.
      try {
        // Drain both independent documents even if either storage write failed.
        const drained = await Promise.allSettled([persistence?.close(), settings?.close(), preferences?.close()]);
        const failure = drained.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      }
      finally {
        accounts?.dispose();
        relay?.close();
        runtime?.dispose();
        await emitTail;
      }
    };
    // Partial initialization safe; native registrations also belong to this scope.
    yield* Effect.addFinalizer(() => Effect.promise(close));
    const captured = yield* Effect.context<Scope.Scope>();
    const run = Effect.runPromiseWith(captured);
    const store = runtime = new RouterRuntime();
    const pool = accounts = new NativeAccounts({
      active: (signal) => run(context.integration.connection.active("openai"), { signal }),
      connections: (signal) => run(context.integration.get({ integrationID: Integration.ID.make("openai") }), { signal }).then(({ data }) => data.connections),
      resolve: (connection, signal) => run(context.integration.connection.resolve(connection), { signal }),
    }, store);
    persistence = new RoutingPersistence({
      get: (key) => run(context.storage.get(key)),
      set: (key, value) => run(context.storage.set(key, JSON.parse(JSON.stringify(value)))),
    }, routingStorageKey(context.location));
    const restored = yield* Effect.promise(() => persistence!.hydrate());
    if (restored) store.restore(restored);
    settings = new SettingsPersistence({
      get: (key) => run(context.storage.get(key)),
      set: (key, value) => run(context.storage.set(key, { version: value.version, enabled: value.enabled })),
    }, settingsStorageKey(context.location));
    store.setEnabled(yield* Effect.promise(() => settings!.hydrate()));
    preferences = new AccountPreferencesPersistence({
      get: (key) => run(context.storage.get(key)),
      set: (key, value) => run(context.storage.set(key, { version: value.version, disabled: [...value.disabled] })),
    }, accountPreferencesKey(context.location));
    store.restoreAccountPreferences(yield* Effect.promise(() => preferences!.hydrate()));
    // Metadata-only, before RPC/hooks: completed children display restored IDs
    // projected onto today's FULL native credential order without model traffic.
    yield* Effect.promise((signal) => pool.refreshMetadata(signal));
    unsubscribeDurable = store.subscribeDurable((state) => persistence!.save(state));
    const transport = relay = new SessionRelay(store, pool);
    const rpc = yield* context.rpc.register(RouterRpc, {
      snapshot: () => Effect.sync(() => store.snapshot()),
      setEnabled: ({ enabled }) => Effect.promise(async () => {
        if (closed) throw new Error("Routing runtime is closed.");
        store.setEnabled(enabled); // desired policy applies before any storage await
        await settings!.save(enabled);
        return store.snapshot(); // current authoritative full state, including concurrent changes
      }),
      accounts: () => Effect.sync(() => store.accountsSnapshot()),
      setAccountEnabled: ({ id, enabled }) => Effect.promise(async () => {
        if (closed) throw new Error("Routing runtime is closed.");
        store.setAccountEnabled(id, enabled); // desired policy applies before storage completes
        await preferences!.save(store.accountPreferences());
        return store.accountsSnapshot();
      }),
    }).pipe(Effect.orDie);
    unsubscribe = store.subscribe((snapshot) => {
      emitTail = emitTail.then(() => run(rpc.events.emit("changed", snapshot))).catch(() => {});
    });
    unsubscribeAccounts = store.subscribeAccounts((snapshot) => {
      emitTail = emitTail.then(() => run(rpc.events.emit("accountsChanged", snapshot))).catch(() => {});
    });

    yield* context.session.hook("model.request", (request) => Effect.promise(async (signal) => {
      if (closed || signal.aborted || !store.enabled) return;
      let eligible = false;
      if (request.model.providerID === "openai") {
        const [provider, models] = await Promise.all([
          run(context.provider.get({ providerID: Provider.ID.make("openai") }), { signal }),
          run(context.model.list(), { signal }),
        ]);
        const model = models.data.find((item) => item.providerID === request.model.providerID && item.id === request.model.id);
        eligible = !!model && (model.type === undefined || model.type === "chat") &&
          provider.data.integrationID === "openai" &&
          NATIVE_PACKAGES.has(model.package ?? provider.data.package ?? "");
        const configuredNative = request.baseURL ?? model?.settings?.baseURL ?? provider.data.settings?.baseURL;
        if (configuredNative !== undefined && (typeof configuredNative !== "string" ||
            ![nativeBase("codex"), nativeBase("token-sharing")].includes(configuredNative.replace(/\/$/, "")))) eligible = false;
        if (eligible) {
          if (closed || signal.aborted || !store.enabled) return;
          const selected = await pool.pool(signal);
          const configured = configuredNative ?? (selected && nativeBase(selected));
          if (!selected || typeof configured !== "string" || configured.replace(/\/$/, "") !== nativeBase(selected)) eligible = false;
          else {
            if (signal.aborted || closed || !store.enabled) return;
            const call = store.begin(request.sessionID, request.kind, request.model);
            request.baseURL = transport.bind(call, selected);
            request.headers = Object.fromEntries(transport.localHeaders(new Headers(request.headers)));
          }
        }
      }
      if (signal.aborted || closed || !store.enabled) return;
      if (!eligible) request.headers = Object.fromEntries(privateHeaders(new Headers(request.headers)));
      if (request.kind === "primary") store.setPrimaryProvider(request.sessionID, eligible);
    }));

    // DIRECT public Effect hook: its signal is native per-invocation cancellation.
    // Do not run this callback via Promise-plugin adapter or detached runPromise.
    yield* context.session.hook("http.request", (event) => Effect.promise(async (signal) => {
      const url = new URL(event.request.url);
      const binding = transport.binding(event.request.url, event.sessionID, event.model, event.kind);
      if (url.origin === transport.origin && !binding) throw new Error("Local routing state expired or transport context mismatch.");
      const headers = binding ? transport.localHeaders(event.request.headers) : privateHeaders(event.request.headers);
      if (!binding && event.request.headers.has(LOCAL_AUTH)) {
        headers.delete("authorization");
        headers.delete("chatgpt-account-id");
        event.request = withHeaders(event.request, headers);
        throw new Error("Managed native destination changed before transport.");
      }
      event.request = withHeaders(event.request, headers);
      if (!binding) return;
      // SAME authenticated relay handler, no native HTTP executor/proxy hop.
      const response = await transport.respondHTTP(event.request, signal);
      if (signal.aborted) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      return response;
    }).pipe(Effect.map((response) => { if (response) event.response = response; })));

    yield* context.session.hook("experimental.ws.handshake", (event) => Effect.sync(() => {
      const origin = new URL(event.url).origin.replace(/^ws:/, "http:");
      const binding = transport.binding(event.url, event.sessionID, event.model, event.kind);
      if (origin === transport.origin && !binding) throw new Error("Local routing state expired or WebSocket context mismatch.");
      const original = new Headers(event.headers);
      if (!binding) {
        event.headers = Object.fromEntries(privateHeaders(original));
        if (original.has(LOCAL_AUTH)) throw new Error("Managed native WebSocket destination changed.");
        return;
      }
      if (!binding.call.exhaustion) store.requireAvailable(binding.call.routing.candidates);
      const headers = transport.localHeaders(original);
      // EACH handshake precedes native affinity/checkpoint/driver compilation.
      headers.set("x-opencode-local-affinity", randomBytes(24).toString("hex"));
      event.headers = Object.fromEntries(headers);
    }));

    yield* context.session.hook("retry", (retry) => Effect.sync(() => {
      // Category/status can be native quota or WS-without-status: HMAC ownership
      // is independent of current credentials/catalog/cache or sibling failures.
      if (store.retryControl.verify(retry)) retry.decision = { retry: false };
    }));

    yield* context.event.subscribe({
      types: ["credential.updated", "credential.switched", "integration.updated", "session.deleted",
        "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    }).pipe(Stream.runForEach((event) => Effect.promise(async (signal) => {
      if (closed) return;
      if (event.type === "credential.updated" || event.type === "credential.switched" || event.type === "integration.updated") {
        if ("integrationID" in event.data && event.data.integrationID !== "openai") return;
        pool.invalidate();
        // Native list updates must reproject idle history too. Reclassification
        // and native refresh remain owned by the next genuine model request.
        await pool.refreshMetadata(signal);
        return;
      }
      if (event.type === "session.deleted") store.removeSession(event.data.sessionID);
      else if ("sessionID" in event.data && typeof event.data.sessionID === "string") {
        if (event.type === "session.execution.interrupted") store.cancelPrimary(event.data.sessionID);
        store.releaseSessionCalls(event.data.sessionID, true);
      }
    }).pipe(Effect.catchCause(() => Effect.void))), Effect.catchCause(() => Effect.void), Effect.forkScoped);
    // Run before registration finalizers on ordinary teardown, while the first
    // finalizer above remains the partial-init safety net (close is idempotent).
    yield* Effect.addFinalizer(() => Effect.promise(close));
  }),
});
