import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { LOCAL_AUTH, nativeBase, type OAuthFamily } from "./accounts";
import { NoEnabledAccountsError, RouterRuntime, type LogicalCall, type RoutingOperation } from "./runtime";
import { compactSuccess, ResponseLifecycle, sseData, sseFrame, terminal, wire429, wireEvent, wsLimit } from "./relay-protocol";
import { CONTROL, ORIGINAL, record, type ManagedFailure } from "./retry-control";
import { webSocketProxy } from "./network";

interface WireFailure {
  readonly transport: "http" | "ws";
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: string;
}
interface Binding {
  readonly call: LogicalCall;
  readonly family: OAuthFamily;
}
interface SocketData {
  binding: Binding;
  headers: Headers;
  first?: { socket: WebSocket; id: string };
  abort?: AbortController;
  pending?: { state: RoutingOperation; abort: AbortController; end(): void };
  unusedLease?: ReturnType<typeof setTimeout>;
}
export interface RelayDependencies {
  headers(id: string, family: OAuthFamily, source: Headers, signal?: AbortSignal): Promise<Headers>;
  /** Dependency injection is server-only, never a plugin/user proxy setting. */
  fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;
  connect?: (url: string, headers: Headers) => WebSocket;
}
const maxBody = 32 * 1024 * 1024;
const maxPrefix = 256 * 1024;
const connectLeaseMs = 10_000; // transport lease, shorter than native15s connect timeout
// DOM lib's constructor omits Bun's documented custom-header overload.
const BunWebSocket = globalThis.WebSocket as unknown as {
  new(url: string, options: Bun.WebSocketOptions): WebSocket;
};
const localError = (message: string, status = 409) => new Response(JSON.stringify({ error: { message } }), {
  status, headers: { "content-type": "application/json" },
});
const cleanResponseHeaders = (input: Headers): Headers => {
  const headers = new Headers(input);
  for (const name of (headers.get("connection") ?? "").split(",")) if (name.trim()) headers.delete(name.trim());
  for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie",
    "upgrade", "proxy-connection", "trailer", "te"]) headers.delete(name);
  return headers;
};
async function boundedBytes(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw new Error("Native response cancelled.");
      const next = await reader.read();
      if (signal.aborted) throw new Error("Native response cancelled.");
      if (next.done) {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return bytes;
      }
      size += next.value.byteLength;
      if (size > maxBody) throw new Error("Native response diagnostic exceeds local limit.");
      chunks.push(next.value);
    }
  } finally { signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
async function boundedText(response: Response, signal: AbortSignal): Promise<string> {
  return new TextDecoder().decode(await boundedBytes(response.body, signal));
}
const failureResponse = (failure: WireFailure): Response =>
  new Response(failure.status === 200 && new Headers(failure.headers).get("content-type")?.includes("text/event-stream")
    ? sseFrame(failure.body) : failure.body, { status: failure.status, headers: failure.headers });
function checkDiagnostic(raw: string): void {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  if (record(value) && (CONTROL in value || ORIGINAL in value)) throw new Error("Reserved diagnostic collision.");
}

/** Owns only loopback transport; the host retains the bundled provider/model/parser. */
export class SessionRelay {
  private readonly auth = randomBytes(32).toString("hex");
  private readonly owned = new Map<string, Binding>();
  private readonly sockets = new Set<ServerWebSocket<SocketData>>();
  private readonly server;
  private closed = false;
  private readonly sendHTTP: NonNullable<RelayDependencies["fetch"]>;
  private readonly connect: (url: string, headers: Headers) => WebSocket;

  constructor(readonly runtime: RouterRuntime, private readonly dependencies: RelayDependencies) {
    this.sendHTTP = dependencies.fetch ?? fetch;
    this.connect = dependencies.connect ?? ((url, headers) => {
      const proxy = webSocketProxy(url);
      return new BunWebSocket(url, { headers: Object.fromEntries(headers), ...(proxy ? { proxy } : {}) });
    });
    this.server = Bun.serve<SocketData>({
      hostname: "127.0.0.1", port: 0,
      maxRequestBodySize: maxBody,
      fetch: (request, server) => this.accept(request, server),
      websocket: {
        maxPayloadLength: maxBody,
        backpressureLimit: maxBody,
        closeOnBackpressureLimit: true,
        idleTimeout: 60, // transport resource limit only; NOT rate/account state
        open: (socket) => {
          this.sockets.add(socket);
          if (socket.data.first) socket.data.unusedLease = setTimeout(() => {
            this.runtime.cancel(socket.data.binding.call);
            socket.close(1001, "Unused native transport lease expired");
          }, connectLeaseMs);
        },
        message: (socket, data) => {
          clearTimeout(socket.data.unusedLease);
          if (typeof data !== "string") { socket.close(1008, "Text native frames required"); return; }
          void this.wsExchange(socket, data).catch((error) =>
            socket.close(1011, error instanceof NoEnabledAccountsError ? error.wireReason : "Local relay exchange failed"));
        },
        close: (socket) => {
          clearTimeout(socket.data.unusedLease);
          this.sockets.delete(socket);
          socket.data.first?.socket.close();
          socket.data.first = undefined;
          if (socket.data.abort) this.runtime.cancel(socket.data.binding.call);
          if (socket.data.pending) {
            this.runtime.cancel(socket.data.binding.call);
            socket.data.pending.end();
            socket.data.pending = undefined;
          }
        },
      },
    });
  }
  get origin(): string { return this.server.url.origin; }

  bind(call: LogicalCall, selected: OAuthFamily): string {
    this.prune();
    this.owned.set(call.handle, { call, family: selected });
    return `${this.origin}/op/${call.handle}`;
  }
  localHeaders(headers: Headers): Headers {
    const copy = new Headers(headers);
    for (const key of [...copy.keys()]) {
      if (key === "authorization" || key === "chatgpt-account-id" || key === "cookie" || key === "api-key" || key === "x-api-key" ||
          key.startsWith("x-opencode-local-")) copy.delete(key);
    }
    copy.set(LOCAL_AUTH, this.auth);
    return copy;
  }
  /** Resolve transport metadata without interpreting model names or HTTP content. */
  binding(url: string, sessionID: string, model: { providerID: string; id: string; variant?: string }, kind: string): Binding | undefined {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return; }
    const httpOrigin = parsed.origin.replace(/^ws:/, "http:");
    if (httpOrigin !== this.origin) return;
    const match = /^\/op\/([0-9a-f-]{36})\/responses(?:\/compact)?$/.exec(parsed.pathname);
    if (!match || parsed.search || parsed.hash || parsed.username || parsed.password) return;
    const binding = this.owned.get(match[1]!);
    const call = binding?.call;
    if (!call || this.runtime.lookup(call.handle) !== call || call.sessionID !== sessionID || call.kind !== kind ||
        call.model?.providerID !== model.providerID || call.model.id !== model.id ||
        call.model.variant !== model.variant) return;
    return binding;
  }
  private prune(): void {
    for (const [handle, binding] of this.owned) if (!this.runtime.contains(binding.call)) this.owned.delete(handle);
  }
  private authenticated(request: Request): Binding | undefined {
    if (this.closed) return;
    const url = new URL(request.url);
    if (url.origin !== this.origin || url.search || url.hash) return;
    const value = request.headers.get(LOCAL_AUTH) ?? "";
    const supplied = Buffer.from(value);
    const expected = Buffer.from(this.auth);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return;
    const match = /^\/op\/([0-9a-f-]{36})\/responses(?:\/compact)?$/.exec(url.pathname);
    if (!match) return;
    const binding = this.owned.get(match[1]!);
    if (!binding || this.runtime.lookup(binding.call.handle) !== binding.call) return;
    return binding;
  }
  private target(binding: Binding, compact = false, ws = false): string {
    return `${nativeBase(binding.family).replace(/^https:/, ws ? "wss:" : "https:")}/responses${compact ? "/compact" : ""}`;
  }
  private async open(url: string, headers: Headers, signal: AbortSignal): Promise<WebSocket> {
    if (signal.aborted) throw new Error("Cancelled.");
    const socket = this.connect(url, headers);
    return new Promise((resolve, reject) => {
      let settled = false;
      const close = () => { try { socket.close(); } catch {} };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        close();
        reject(new Error(message));
      };
      const abort = () => fail("Cancelled.");
      const timer = setTimeout(() => fail("Native upstream WebSocket connection lease expired."), connectLeaseMs);
      signal.addEventListener("abort", abort, { once: true });
      socket.onopen = () => {
        if (signal.aborted || settled) { close(); return; }
        settled = true;
        cleanup();
        resolve(socket);
      };
      socket.onerror = () => fail("Native upstream WebSocket unavailable.");
      socket.onclose = () => fail("Native upstream WebSocket closed before opening.");
    });
  }
  private async accept(request: Request, server: Bun.Server<SocketData>): Promise<Response | undefined> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return this.respondHTTP(request);
    const binding = this.authenticated(request);
    if (!binding) return localError("Local routing state expired or access denied.", 403);
    if (binding.call.cancelled) return localError("Local routing operation cancelled.");
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (request.method !== "GET" || new URL(request.url).pathname.endsWith("/compact") ||
          binding.family !== "codex") return localError("Invalid native WebSocket route.", 400);
      // Preconnect only; NO model frame/candidate attempt is sent. Rejecting the
      // local handshake lets native transport choose its own HTTP fallback with
      // the SAME capability, without restarting an entered account loop.
      if (binding.call.exhaustion) {
        if (server.upgrade(request, { data: { binding, headers: request.headers } })) return;
        return localError("Local upgrade failed.", 400);
      }
      let pending: ReturnType<SessionRelay["start"]>;
      try { pending = this.start(binding); } catch { return localError("Local native exchange busy or expired."); }
      const abort = pending.abort;
      const onAbort = () => this.runtime.cancel(binding.call);
      request.signal.addEventListener("abort", onAbort, { once: true });
      let first: SocketData["first"];
      let upgraded = false;
      try {
        for (const id of pending.state.routing.candidates) {
          if (pending.state.limited.has(id) || !this.runtime.available(id)) continue;
          const headers = await this.dependencies.headers(id, binding.family, request.headers, abort.signal);
          if (!this.runtime.available(id)) continue; // disabled during native refresh
          const socket = await this.open(this.target(binding, false, true), headers, abort.signal);
          if (!this.runtime.available(id)) { socket.close(); continue; } // preconnect sent NO model frame
          first = { socket, id };
          if (this.closed || binding.call.cancelled || abort.signal.aborted) throw new Error("Cancelled.");
          if (server.upgrade(request, { data: { binding, headers: request.headers, first, pending } })) {
            upgraded = true;
            return;
          }
          socket.close();
          break;
        }
        this.runtime.requireAvailable(pending.state.routing.candidates);
      } catch {
        first?.socket.close();
        return localError("Native WebSocket unavailable; native fallback may proceed.", 502);
      } finally {
        if (!upgraded) pending.end();
        request.signal.removeEventListener("abort", onAbort);
      }
      return localError("Local upgrade failed.", 400);
    }
    return localError("Invalid native transport.", 400);
  }
  /** Same authenticated HTTP handler for listener and public hook in-process dispatch. */
  async respondHTTP(request: Request, invocationSignal?: AbortSignal): Promise<Response> {
    const binding = this.authenticated(request);
    if (!binding) return localError("Local routing state expired or access denied.", 403);
    if (request.method !== "POST" || request.headers.has("upgrade")) return localError("Method not allowed.", 405);
    if (binding.call.cancelled) return localError("Local routing operation cancelled.");
    return this.httpExchange(binding, request, invocationSignal);
  }
  private start(binding: Binding): { state: RoutingOperation; abort: AbortController; end(): void } {
    const state = this.runtime.enter(binding.call);
    const abort = new AbortController();
    binding.call.aborts.add(abort);
    return { state, abort, end: () => {
      binding.call.aborts.delete(abort);
      this.runtime.end(state);
    } };
  }
  private seal(binding: Binding, raw: string, url: string): string {
    const call = binding.call;
    if (!call.model) throw new Error("Missing native model context.");
    return this.runtime.retryControl.seal(raw, {
      sessionID: call.sessionID, model: call.model, kind: call.kind, handle: call.handle,
    } satisfies ManagedFailure, url);
  }
  private cached(binding: Binding, state: RoutingOperation): WireFailure | undefined {
    return state.retainedError as WireFailure | undefined;
  }
  private failure(binding: Binding, state: RoutingOperation, failure: WireFailure, requestURL = this.target(binding)): WireFailure {
    const body = this.seal(binding, failure.body, requestURL);
    const final = { ...failure, body };
    this.runtime.retain(state, final);
    return final;
  }
  private async httpExchange(binding: Binding, request: Request, invocationSignal?: AbortSignal): Promise<Response> {
    // Native may request rejection-related HTTP fallback AFTER an accepted WS
    // model send. Without a proven safe handoff, do NOT bridge/replay that work.
    // A validated success may deliberately start a fresh auxiliary/nudge exchange.
    if (binding.call.sentWebSocket && binding.call.outcome !== "success") {
      return localError("Native post-send transport handoff cannot be safely replayed.");
    }
    let exchange: ReturnType<SessionRelay["start"]>;
    try { exchange = this.start(binding); } catch (error) {
      if (error instanceof NoEnabledAccountsError) throw error;
      return localError("Local routing state expired, cancelled or busy.");
    }
    const { state, abort } = exchange;
    const signal = invocationSignal ? AbortSignal.any([request.signal, invocationSignal]) : request.signal;
    const cancel = () => { this.runtime.cancel(binding.call); };
    signal.addEventListener("abort", cancel, { once: true });
    let streaming = false;
    let preHandoff: AsyncGenerator<string> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", cancel);
      exchange.end();
    };
    try {
      const cached = this.cached(binding, state);
      if (cached) return cached.transport === "http"
        ? failureResponse(cached)
        : localError("Native exchange already terminated on WebSocket.");
      if (signal.aborted) { cancel(); throw new Error("Cancelled."); }
      const body = (await boundedBytes(request.body, abort.signal)).buffer;
      if (body.byteLength > maxBody) return localError("Native request too large.", 413);
      const encoding = request.headers.get("content-encoding");
      const plain = encoding === "zstd" ? Bun.zstdDecompressSync(body) :
        encoding === "gzip" ? Bun.gunzipSync(new Uint8Array(body)) :
        encoding === "deflate" ? Bun.inflateSync(new Uint8Array(body)) :
        !encoding || encoding === "identity" ? new Uint8Array(body) : undefined;
      if (!plain || plain.byteLength > maxBody) return localError("Unsupported or oversized native request encoding.", 413);
      const canonical: unknown = JSON.parse(new TextDecoder().decode(plain));
      if (!record(canonical) || typeof canonical.model !== "string" || !Array.isArray(canonical.input) ||
          canonical.previous_response_id != null || CONTROL in canonical || ORIGINAL in canonical) {
        return localError("Full native canonical history is required.");
      }
      const compact = new URL(request.url).pathname.endsWith("/compact");
      let last: WireFailure | undefined;
      for (const id of state.routing.candidates) {
        if (abort.signal.aborted || binding.call.cancelled) throw new Error("Cancelled.");
        if (state.limited.has(id) || !this.runtime.available(id)) continue;
        const headers = await this.dependencies.headers(id, binding.family, request.headers, abort.signal);
        if (!this.runtime.available(id)) continue;
        if (abort.signal.aborted || binding.call.cancelled) throw new Error("Cancelled.");
        state.tried.add(id);
        const response = await this.sendHTTP(this.target(binding, compact), {
          method: "POST", headers, body, signal: abort.signal, redirect: "manual",
        });
        // Never follow a redirect with a selected credential, including same-origin.
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          return localError("Native upstream redirect refused.", 502);
        }
        if (response.status === 429) {
          const raw = await boundedText(response, abort.signal);
          checkDiagnostic(raw);
          state.limited.add(id);
          last = { transport: "http", status: response.status, headers: [...cleanResponseHeaders(response.headers)], body: raw };
          continue;
        }
        if (!response.ok || compact) {
          const raw = await boundedText(response, abort.signal);
          checkDiagnostic(raw);
          if (response.ok && await compactSuccess(raw, abort.signal) && !abort.signal.aborted) this.runtime.complete(state, id);
          return new Response(raw, { status: response.status, headers: cleanResponseHeaders(response.headers) });
        }
        if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
          // Non-SSE bodies cannot outlive the pending cancellable hook unnoticed.
          // Preserve bytes; only decoded length/encoding/hop headers are adjusted.
          const bytes = response.body ? await boundedBytes(response.body, abort.signal) : null;
          return new Response(bytes, { status: response.status, headers: cleanResponseHeaders(response.headers) });
        }
        // Pull the safe protocol prefix before returning an HTTP200 to the host.
        // A pre-output SSE429 can still select another account without exposing
        // abandoned response IDs/setup to the native parser.
        const iterator = sseData(response.body, abort.signal)[Symbol.asyncIterator]();
        preHandoff = iterator;
        const lifecycle = new ResponseLifecycle();
        const prefix: string[] = [];
        let invalidFrame: string | undefined;
        let size = 0;
        let nextAccount = false;
        for (;;) {
          const next = await iterator.next();
          if (next.done) break; // preserve normal EOF; HOST diagnoses incomplete native stream
          checkDiagnostic(next.value);
          let event: ReturnType<typeof wireEvent>;
          try { event = wireEvent(next.value); }
          catch {
            // Original invalid wire still belongs to HOST's bundled parser.
            // Do not turn its deterministic parse failure into a retryable502.
            invalidFrame = next.value;
            prefix.push(next.value);
            break;
          }
          lifecycle.observe(event);
          if (wire429(event) && !lifecycle.visible) {
            state.limited.add(id);
            last = { transport: "http", status: response.status, headers: [...cleanResponseHeaders(response.headers)], body: next.value };
            nextAccount = true;
            await iterator.return?.(undefined);
            preHandoff = undefined;
            break;
          }
          prefix.push(next.value);
          if (!lifecycle.visible && !terminal(event)) {
            size += next.value.length;
            if (size > maxPrefix) throw new Error("Native setup prefix exceeds local limit.");
          }
          if (lifecycle.visible || terminal(event)) break;
        }
        if (nextAccount) continue;
        if (abort.signal.aborted || binding.call.cancelled) throw new Error("Cancelled.");
        const encoder = new TextEncoder();
        const encode = (raw: string) => encoder.encode(sseFrame(raw));
        let endPromise: Promise<void> | undefined;
        let unusedLease: ReturnType<typeof setTimeout>;
        const end = (): Promise<void> => endPromise ??= (async () => {
          clearTimeout(unusedLease);
          abort.signal.removeEventListener("abort", onAbort);
          try { await iterator.return?.(undefined); } finally { release(); }
        })();
        const onAbort = () => { void end(); };
        abort.signal.addEventListener("abort", onAbort, { once: true });
        // Cancellation in the small hook→reader gap is not publicly observable.
        // No pulls => no later account attempts/terminal commits. Bound only the
        // abandoned transport resource, NOT any rate/account eligibility state.
        unusedLease = setTimeout(() => { cancel(); void end(); }, 60_000);
        const stream = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            clearTimeout(unusedLease);
            try {
              if (abort.signal.aborted || binding.call.cancelled) throw new Error("Cancelled.");
              let raw = prefix.shift();
              if (raw === undefined) {
                const next = await iterator.next();
                if (next.done) { controller.close(); await end(); return; }
                raw = next.value;
                checkDiagnostic(raw);
                try { lifecycle.observe(wireEvent(raw)); } catch { invalidFrame = raw; }
              }
              if (raw === invalidFrame) {
                controller.enqueue(encode(raw));
                controller.close();
                await end();
                return;
              }
              const event = wireEvent(raw);
              if (wire429(event)) {
                raw = this.failure(binding, state, {
                  transport: "http", status: response.status,
                  headers: [...cleanResponseHeaders(response.headers)], body: raw,
                }).body;
              }
              if (terminal(event) && lifecycle.success && !abort.signal.aborted && !binding.call.cancelled) {
                this.runtime.complete(state, id);
              }
              controller.enqueue(encode(raw));
              if (terminal(event)) { controller.close(); await end(); }
            } catch (error) { controller.error(error); await end(); }
          },
          cancel: async () => { cancel(); abort.abort(); await end(); },
        }, { highWaterMark: 0 }); // no eager full-response queue before HOST reads
        const result = new Response(stream, { status: response.status, headers: cleanResponseHeaders(response.headers) });
        streaming = true;
        preHandoff = undefined; // body now owns iterator/end/release
        return result;
      }
      this.runtime.requireAvailable(state.routing.candidates);
      if (!last) return localError("No native accounts remain available.");
      const final = this.failure(binding, state, last, this.target(binding, compact));
      return failureResponse(final);
    } catch (error) {
      if (error instanceof NoEnabledAccountsError) throw error;
      if (!abort.signal.aborted && !binding.call.cancelled) this.runtime.requireAvailable(state.routing.candidates);
      return localError("Local native exchange failed or was cancelled.", 502);
    } finally {
      if (!streaming) {
        // Includes exceptions thrown OUTSIDE the suspended generator (reserved
        // fields, lifecycle, prefix bound). Cancel upstream before relinquishing
        // the controller/entry, so later dispose is never the only cleanup path.
        abort.abort();
        try { await preHandoff?.return?.(undefined); } catch {}
        finally { release(); }
      }
    }
  }

  private async wsExchange(host: ServerWebSocket<SocketData>, frame: string): Promise<void> {
    const { binding } = host.data;
    const request: unknown = JSON.parse(frame);
    if (!record(request) || request.type !== "response.create" || request.previous_response_id !== undefined ||
        CONTROL in request || ORIGINAL in request) throw new Error("Full native history required.");
    const exchange = host.data.pending ?? this.start(binding);
    host.data.pending = undefined;
    host.data.abort = exchange.abort;
    const { state, abort } = exchange;
    try {
      const cached = this.cached(binding, state);
      if (cached) {
        if (cached.transport !== "ws") throw new Error("Native exchange already terminated on HTTP.");
        host.send(cached.body);
        return;
      }
      let last: string | undefined;
      for (const id of state.routing.candidates) {
        if (abort.signal.aborted || binding.call.cancelled) throw new Error("Cancelled.");
        if (state.limited.has(id) || !this.runtime.available(id)) continue;
        const first = host.data.first;
        host.data.first = undefined;
        let socket: WebSocket;
        if (first?.id === id && first.socket.readyState === WebSocket.OPEN) socket = first.socket;
        else {
          first?.socket.close();
          const headers = await this.dependencies.headers(id, binding.family, host.data.headers, abort.signal);
          if (!this.runtime.available(id)) continue;
          socket = await this.open(this.target(binding, false, true), headers, abort.signal);
        }
        if (!this.runtime.available(id)) { socket.close(); continue; }
        if (abort.signal.aborted || binding.call.cancelled) { socket.close(); throw new Error("Cancelled."); }
        state.tried.add(id);
        const result = await this.wsAttempt(socket, host, binding, state, id, frame, abort.signal);
        if (result.retry) { state.limited.add(id); last = result.retry; continue; }
        return;
      }
      this.runtime.requireAvailable(state.routing.candidates);
      if (!last) throw new Error("No native accounts available.");
      const final = this.failure(binding, state, { transport: "ws", status: 0, headers: [], body: last });
      host.send(final.body);
    } finally {
      host.data.abort = undefined;
      host.data.first?.socket.close();
      host.data.first = undefined;
      exchange.end();
    }
  }

  private wsAttempt(
    socket: WebSocket, host: ServerWebSocket<SocketData>, binding: Binding,
    state: RoutingOperation, accountID: string, frame: string, signal: AbortSignal,
  ): Promise<{ retry?: string; success?: boolean }> {
    return new Promise((resolve, reject) => {
      const lifecycle = new ResponseLifecycle();
      const prefix: string[] = [];
      let size = 0, settled = false;
      const finish = (value?: { retry?: string; success?: boolean }, error?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
        if (error) reject(error); else resolve(value!);
      };
      const cancel = () => finish(undefined, new Error("Cancelled."));
      signal.addEventListener("abort", cancel, { once: true });
      socket.onerror = () => finish(undefined, new Error("Native WebSocket failed."));
      socket.onclose = () => finish(undefined, new Error("Truncated native WebSocket response."));
      socket.onmessage = (message) => {
        try {
          if (signal.aborted) throw new Error("Cancelled.");
          if (typeof message.data !== "string" || message.data.length > maxBody) throw new Error("Invalid native frame.");
          const raw = message.data;
          checkDiagnostic(raw);
          let event: ReturnType<typeof wireEvent>;
          try { event = wireEvent(raw); }
          catch { host.send(raw); finish({}); return; }
          lifecycle.observe(event);
          if (wsLimit(event)) {
            if (!lifecycle.visible) { finish({ retry: raw }); return; }
            const final = this.failure(binding, state, { transport: "ws", status: 0, headers: [], body: raw });
            host.send(final.body);
            finish({});
            return;
          }
          if (!lifecycle.visible && !terminal(event)) {
            size += raw.length;
            if (size > maxPrefix) throw new Error("Native setup prefix too large.");
            prefix.push(raw);
          } else {
            for (const pending of prefix.splice(0)) host.send(pending);
            if (terminal(event) && lifecycle.success && !signal.aborted && !binding.call.cancelled) {
              this.runtime.complete(state, accountID);
            }
            host.send(raw);
          }
          if (terminal(event)) finish({ success: lifecycle.success });
        } catch { finish(undefined, new Error("Invalid native lifecycle.")); }
      };
      if (signal.aborted) { cancel(); return; }
      if (!this.runtime.available(accountID)) { finish(undefined, new NoEnabledAccountsError()); return; }
      binding.call.sentWebSocket = true;
      socket.send(frame); // ORIGINAL native frame, no history reconstruction.
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const binding of this.owned.values()) this.runtime.cancel(binding.call);
    for (const socket of this.sockets) socket.close(1001, "Local relay closed");
    this.owned.clear();
    this.server.stop(true);
  }
}
