import { expect, test } from "bun:test";
import { SessionRelay } from "../src/relay";
import { NoEnabledAccountsError, RouterRuntime } from "../src/runtime";
import { LOCAL_AUTH, upstreamHeaders } from "../src/accounts";
import { CONTROL, type ModelRef } from "../src/retry-control";
import { ResponseLifecycle, wireEvent, compactSuccess, wsLimit } from "../src/relay-protocol";
import { ai, AI } from "@opencode/ai/effect";
import { model as nativeModel } from "@opencode/ai/providers/openai";
import { Effect, Stream } from "effect";

const NativeSocket = globalThis.WebSocket as unknown as {
  new(url: string, options: Bun.WebSocketOptions): WebSocket;
};
const model: ModelRef = { providerID: "openai", id: "gpt-5", variant: "high" };
const throttle = JSON.stringify({ type: "error", status: 429, code: "rate_limit_exceeded", message: "fixture throttle" });
const quota = JSON.stringify({ type: "error", status_code: 429,
  error: { code: "subscription_sharing_usage_limit_exceeded", message: "The usage limit has been reached" } });
function events(id = "resp", text = "visible") {
  const item = { id: `m_${id}`, type: "message", status: "completed", role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
    { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}
const sse = (frames: readonly unknown[]) => frames.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
const compactBody = JSON.stringify({ object: "response.compaction", output: [{ type: "compaction", id: "cp", encrypted_content: "opaque" }] });
function toolEvents(mode: string): unknown[] {
  if (mode === "reasoning-valid") {
    const item = { id: "reasoning", type: "reasoning", summary: [{ type: "summary_text", text: "Reason" }], encrypted_content: "opaque" };
    const text = events();
    return [text[0],
      { type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
      { type: "response.reasoning_summary_text.delta", item_id: item.id, output_index: 0, summary_index: 0, delta: "Reason" },
      { type: "response.reasoning_summary_text.done", item_id: item.id, output_index: 0, summary_index: 0, text: "Reason" },
      { type: "response.output_item.done", output_index: 0, item },
      ...text.slice(1, -1).map((event) => "output_index" in event ? { ...event, output_index: 1 } : event),
      { ...text.at(-1), response: { ...text.at(-1)!.response, output: [item, text.at(-1)!.response!.output![0]] } },
    ];
  }
  const custom = mode === "custom-valid";
  const hosted = mode === "hosted-valid";
  const input = '// @options: {"timeout":5000}\nprint("synthetic only")';
  const arguments_ = mode === "bad-tool" ? "{broken" : '{"answer":42}';
  const item = hosted ? { type: "web_search_call", id: "hosted", status: "completed", action: { type: "search", query: "fixture" } }
    : custom ? { type: "custom_tool_call", id: "custom", call_id: "call", name: "code", input }
      : { type: "function_call", id: "tool", call_id: "call", name: "action", arguments: arguments_ };
  return [events()[0],
    { type: "response.output_item.added", output_index: 0, item: { ...item,
      ...(!hosted ? custom ? { input: "" } : { arguments: "" } : {}) } },
    ...(!hosted ? [{
      type: custom ? "response.custom_tool_call_input.delta" : "response.function_call_arguments.delta",
      item_id: item.id, output_index: 0, delta: custom ? input : arguments_,
    }] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp", status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(2); }
  throw new Error("Fixture condition not reached");
};
type Mode = "success" | "failover" | "exhaust" | "quota" | "stream" | "post" | "tool" | "incomplete" |
  "truncated" | "malformed" | "redirect" | "collision" | "non429" | "refuse" | "sse429" | "gzip" | "gzip429" | "candidate-connect-fail" |
  "function-valid" | "custom-valid" | "hosted-valid" | "reasoning-valid" | "bad-tool";

function fixture(mode: Mode = "success", count = 3, capacity = 2048) {
  const runtime = new RouterRuntime(capacity);
  runtime.setAccounts(Array.from({ length: count }, (_, i) => ({ id: `a${i}`, index: i + 2 })));
  const captures: { account: string; headers: Headers; body: string; transport: string; path: string }[] = [];
  const handshakes: string[] = [];
  const gate = deferred();
  let current = mode;
  let limitWire: string | undefined;
  const upstream = Bun.serve<{ account: string }>({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      const account = req.headers.get("authorization")!;
      if (req.headers.get("upgrade") === "websocket") {
        handshakes.push(account);
        if (current === "refuse" || (current === "candidate-connect-fail" && account === "Bearer fake-a1")) return new Response("real owned fixture refusal", { status: 400 });
        if (server.upgrade(req, { data: { account } })) return;
        return new Response("bad fixture upgrade", { status: 400 });
      }
      captures.push({ account, headers: new Headers(req.headers), body: await req.text(), transport: "http", path: new URL(req.url).pathname });
      if (current === "gzip" || current === "gzip429") {
        const raw = current === "gzip" ? sse(events()) : throttle;
        const bytes = Bun.gzipSync(raw);
        return new Response(bytes, { status: current === "gzip" ? 200 : 429, headers: {
          "content-encoding": "gzip", "content-length": String(bytes.byteLength),
          "content-type": current === "gzip" ? "text/event-stream" : "application/json",
          connection: "x-fixture-hop", "x-fixture-hop": "remove-before-host",
        } });
      }
      if (current === "redirect") return new Response(null, { status: 307, headers: { location: "https://not-authorized.invalid" } });
      if (current === "collision") return new Response(JSON.stringify({ error: { message: "429" }, [CONTROL]: "hostile" }), { status: 429 });
      if (current === "non429") return new Response('{"error":{"message":"429 words","code":"rate_limit_exceeded"}}', { status: 400 });
      if (["exhaust", "quota"].includes(current) || ((["failover", "refuse"].includes(current) || current.endsWith("-valid")) && account === "Bearer fake-a0")) {
        return new Response(current === "quota" ? quota : throttle, { status: 429, headers: { "retry-after": "native-only", "content-type": "application/json" } });
      }
      if (new URL(req.url).pathname.endsWith("/compact")) return new Response(compactBody);
      if (current.endsWith("-valid") || current === "bad-tool") {
        return new Response(sse(toolEvents(current)), { headers: { "content-type": "text/event-stream" } });
      }
      if (current === "sse429" && account === "Bearer fake-a0") {
        return new Response(sse([events()[0], throttle]), { headers: { "content-type": "text/event-stream" } });
      }
      const frames = events();
      if (current === "incomplete") frames[frames.length - 1] = {
        type: "response.incomplete", response: { id: "resp", status: "incomplete", output: [] },
      } as any;
      if (current === "malformed") return new Response("data: not-json\n\n", { headers: { "content-type": "text/event-stream" } });
      if (current === "truncated") return new Response(sse(frames.slice(0, 4)), { headers: { "content-type": "text/event-stream" } });
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(sse(frames.slice(0, 4))));
          if (["stream", "post", "tool"].includes(current)) await gate.promise;
          try {
            controller.enqueue(new TextEncoder().encode(["post", "tool"].includes(current) ? sse([throttle]) : sse(frames.slice(4))));
            controller.close();
          } catch {}
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      async message(socket, body) {
        captures.push({ account: socket.data.account, body: String(body), transport: "ws", headers: new Headers(), path: "/responses" });
        if (["exhaust", "quota"].includes(current) || ((["failover", "candidate-connect-fail"].includes(current) || current.endsWith("-valid")) && socket.data.account === "Bearer fake-a0")) {
          if (limitWire && JSON.parse(limitWire).type === "response.failed") socket.send(JSON.stringify(events()[0]));
          socket.send(limitWire ?? (current === "quota" ? quota : throttle)); return;
        }
        if (current.endsWith("-valid") || current === "bad-tool") {
          for (const event of toolEvents(current)) socket.send(JSON.stringify(event));
          return;
        }
        const frames = events();
        if (current === "incomplete") frames[frames.length - 1] = { type: "response.incomplete", response: { id: "resp", status: "incomplete" } } as any;
        if (current === "malformed") { socket.send("not-json"); return; }
        if (current === "tool") frames[1] = { type: "response.output_item.added", output_index: 0,
          item: { type: "function_call", id: "tool", call_id: "call", name: "action", arguments: "" } } as any;
        for (const event of frames.slice(0, 4)) socket.send(JSON.stringify(event));
        if (["stream", "post", "tool"].includes(current)) await gate.promise;
        if (current === "truncated") { socket.close(); return; }
        if (["post", "tool"].includes(current)) { socket.send(throttle); return; }
        for (const event of frames.slice(4)) socket.send(JSON.stringify(event));
      },
    },
  });
  const resolved: string[] = [];
  const relay = new SessionRelay(runtime, {
    headers: async (id, family, source) => {
      resolved.push(id);
      const headers = upstreamHeaders(source);
      headers.set("authorization", `Bearer fake-${id}`);
      if (family === "codex" && id !== "a1") headers.set("chatgpt-account-id", `account-${id}`);
      return headers;
    },
    fetch: ((input, options) => {
      const url = new URL(String(input));
      expect(["https://chatgpt.com", "https://api.openai.com"]).toContain(url.origin);
      expect(options?.redirect).toBe("manual");
      return fetch(`${upstream.url.origin}${url.pathname.replace("/backend-api/codex", "").replace("/v1", "")}`, options);
    }) as typeof fetch,
    connect: (url, headers) => {
      expect(url).toBe("wss://chatgpt.com/backend-api/codex/responses");
      expect(headers.has(LOCAL_AUTH)).toBe(false);
      expect(headers.has("x-opencode-local-affinity")).toBe(false);
      return new NativeSocket(`${upstream.url.origin.replace("http:", "ws:")}/responses`, { headers: Object.fromEntries(headers) });
    },
  });
  const call = (session = "s", kind: "primary" | "compaction" | "generate" | "title" = "primary", selected: "codex" | "token-sharing" = "codex") => {
    const entry = runtime.begin(session, kind, model);
    runtime.setPrimaryProvider(session, true);
    const base = relay.bind(entry, selected);
    const headers = relay.localHeaders(new Headers({ authorization: "Bearer never-upstream-active", "chatgpt-account-id": "stale",
      originator: "opencode", "session-id": "native-affinity", "x-opencode-local-affinity": "private" }));
    return { entry, base, headers };
  };
  const http = (op: ReturnType<typeof call>, compact = false, signal?: AbortSignal) =>
    fetch(`${op.base}/responses${compact ? "/compact" : ""}`, {
      method: "POST", headers: op.headers, body: '{"model":"gpt-5","input":[{"role":"user","content":"full history"}]}', signal,
    });
  const ws = async (op: ReturnType<typeof call>, frame = '{"type":"response.create","model":"gpt-5","input":[{"role":"user","content":"full history"}]}') => {
    const socket = new NativeSocket(`${op.base.replace("http:", "ws:")}/responses`, { headers: Object.fromEntries(op.headers) });
    const received: string[] = [];
    let failure = "";
    const done = new Promise<void>((resolve, reject) => {
      socket.onopen = () => socket.send(frame);
      socket.onmessage = (event) => {
        const raw = String(event.data); received.push(raw);
        const e = JSON.parse(raw);
        if (["error", "response.failed", "response.incomplete", "response.completed"].includes(e.type)) resolve();
      };
      socket.onerror = () => { failure = "error"; resolve(); };
      socket.onclose = () => { failure ||= "closed"; resolve(); };
    });
    return { socket, received, done, failure: () => failure };
  };
  return { runtime, relay, captures, handshakes, gate, resolved, call, http, ws,
    setWire: (wire: unknown) => { limitWire = JSON.stringify(wire); },
    mode: (value: Mode) => { current = value; },
    close: () => { gate.resolve(); relay.close(); runtime.dispose(); upstream.stop(true); } };
}

test("disabled primary candidate never receives HTTP or WS model traffic; one enabled account retains full native index", async () => {
  for (const transport of ["http", "ws"]) {
    const f = fixture("success", 2);
    try {
      f.runtime.setAccountEnabled("a0", false);
      const op = f.call("enabled-only");
      if (transport === "http") await (await f.http(op)).text();
      else {
        const result = await f.ws(op);
        await result.done;
        result.socket.close();
      }
      await until(() => op.entry.inFlight === 0);
      expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a1"]);
      expect(f.runtime.snapshot().assignments).toEqual([{ sessionID: "enabled-only", accountIndex: 3 }]);
      expect(op.entry.outcome).toBe("success");
    } finally { f.close(); }
  }
});

test("HTTP policy is rechecked AFTER pending auth resolution; skip disabled candidate, or owned empty error with zero sends", async () => {
  for (const allOff of [false, true]) {
    const runtime = new RouterRuntime();
    runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
    const began = deferred(), gate = deferred();
    const sends: string[] = [];
    const relay = new SessionRelay(runtime, {
      headers: async (id, _family, headers) => {
        if (id === "a") { began.resolve(); await gate.promise; }
        const result = upstreamHeaders(headers); result.set("authorization", id); return result;
      },
      fetch: async (_input, init) => {
        sends.push(new Headers(init?.headers).get("authorization")!);
        return new Response(sse(events()), { headers: { "content-type": "text/event-stream" } });
      },
      connect: () => { throw new Error("No WS IO expected."); },
    });
    try {
      const call = runtime.begin("s", "primary", model);
      const base = relay.bind(call, "codex");
      const pending = relay.respondHTTP(new Request(base + "/responses", { method: "POST",
        headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}' }));
      const outcome = pending.then((response) => response, (error) => error);
      await began.promise;
      runtime.setAccountEnabled("a", false);
      if (allOff) runtime.setAccountEnabled("b", false);
      gate.resolve();
      const result = await outcome;
      if (allOff) {
        expect(result).toBeInstanceOf(NoEnabledAccountsError);
        expect(result.message).toContain("[opencode-openai-session-router] All OpenAI accounts are disabled");
        expect(result.message).toContain("/oai-router-accounts");
        expect(result.message).not.toContain("ACC");
        expect(sends).toEqual([]);
      } else {
        expect(result).toBeInstanceOf(Response);
        await result.text();
        expect(sends).toEqual(["b"]);
        expect(runtime.router.getAssignedAccount("s")).toBe("b");
      }
      expect(call.inFlight).toBe(0);
    } finally { gate.resolve(); relay.close(); runtime.dispose(); }
  }
});

test("disabled/re-enabled stale auxiliary handle never forgets A429 across B500; completed nudge alone gets fresh bounds", async () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
  const sends: string[] = [];
  let successful = false;
  const relay = new SessionRelay(runtime, {
    headers: async (id, _family, headers) => { const result = upstreamHeaders(headers); result.set("authorization", id); return result; },
    fetch: async (_input, init) => {
      const id = new Headers(init?.headers).get("authorization")!;
      sends.push(id);
      return id === "a" ? new Response(throttle, { status: 429 }) :
        successful ? new Response(compactBody) : new Response("synthetic500", { status: 500 });
    },
  });
  try {
    const call = runtime.begin("s", "compaction", model);
    const base = relay.bind(call, "codex");
    const request = () => new Request(base + "/responses/compact", { method: "POST",
      headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}' });
    expect((await relay.respondHTTP(request())).status).toBe(500);
    expect(sends).toEqual(["a", "b"]);
    runtime.setAccountEnabled("a", false); runtime.setAccountEnabled("b", false);
    await expect(relay.respondHTTP(request())).rejects.toBeInstanceOf(NoEnabledAccountsError);
    expect(sends).toEqual(["a", "b"]);
    runtime.setAccountEnabled("a", true);
    expect((await relay.respondHTTP(request())).status).toBe(409); // a remains rate-latched, not resent
    expect([...call.limited]).toEqual(["a"]);
    expect(sends).toEqual(["a", "b"]);
    runtime.setAccountEnabled("b", true); successful = true;
    await (await relay.respondHTTP(request())).text();
    expect(sends).toEqual(["a", "b", "b"]);
    expect(call.outcome).toBe("success");
    expect(runtime.router.getAssignedAccount("s")).toBe("b");
    await (await relay.respondHTTP(request())).text();
    expect(sends).toEqual(["a", "b", "b", "b"]);
    expect([...call.limited]).toEqual([]);
  } finally { relay.close(); runtime.dispose(); }
});

test("already-sent HTTP/WS visible responses finish after account disable without cancellation/replay", async () => {
  for (const transport of ["http", "ws"]) {
    const f = fixture("stream", 2);
    try {
      const op = f.call("sent");
      if (transport === "http") {
        const response = await f.http(op);
        f.runtime.setAccountEnabled("a0", false);
        f.gate.resolve();
        expect(await response.text()).toContain("response.completed");
      } else {
        const response = await f.ws(op);
        await until(() => response.received.some((raw) => raw.includes("response.output_text.delta")));
        f.runtime.setAccountEnabled("a0", false);
        f.gate.resolve();
        await response.done;
        expect(response.received.some((raw) => raw.includes("response.completed"))).toBe(true);
        response.socket.close();
      }
      await until(() => op.entry.inFlight === 0);
      expect(op.entry.cancelled).not.toBe(true);
      expect(op.entry.outcome).toBe("success");
      expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0"]);
      expect(f.runtime.router.getAssignedAccount("sent")).toBe("a0"); // history retained, no policy erase
      expect(f.call("next").entry.routing.candidates).toEqual(["a1"]);
    } finally { f.close(); }
  }
});

test("WS preconnected but unsent disabled account is replaced before original native model frame", async () => {
  const f = fixture("success", 2);
  let socket: WebSocket | undefined;
  try {
    const op = f.call("prepared");
    socket = new NativeSocket(op.base.replace("http:", "ws:") + "/responses", { headers: Object.fromEntries(op.headers) });
    const opened = new Promise<void>((resolve, reject) => {
      socket!.onopen = () => resolve(); socket!.onerror = () => reject(new Error("Fixture upgrade failed."));
    });
    const done = new Promise<void>((resolve) => {
      socket!.onmessage = (event) => { if (String(event.data).includes("response.completed")) resolve(); };
    });
    await opened;
    f.runtime.setAccountEnabled("a0", false);
    socket.send('{"type":"response.create","model":"gpt-5","input":[]}');
    await done;
    await until(() => op.entry.inFlight === 0);
    expect(f.handshakes).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
    expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a1"]);
    expect(op.entry.outcome).toBe("success");
  } finally { socket?.close(); f.close(); }
});

test("WS disable DURING upstream preconnect closes unsent A socket and opens B, never sends A model frame", async () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
  const began = deferred(), gate = deferred();
  const handshakes: string[] = [], frames: string[] = [], closed: string[] = [];
  const upstream = Bun.serve<{ id: string }>({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const id = request.headers.get("authorization")!;
      handshakes.push(id);
      if (id === "a") { began.resolve(); await gate.promise; }
      if (server.upgrade(request, { data: { id } })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      message(socket) { frames.push(socket.data.id); for (const event of events()) socket.send(JSON.stringify(event)); },
      close(socket) { closed.push(socket.data.id); },
    },
  });
  const relay = new SessionRelay(runtime, {
    headers: async (id, _family, headers) => { const result = upstreamHeaders(headers); result.set("authorization", id); return result; },
    connect: (_url, headers) => new NativeSocket(upstream.url.origin.replace("http:", "ws:"), { headers: Object.fromEntries(headers) }),
  });
  let socket: WebSocket | undefined;
  try {
    const call = runtime.begin("s", "primary", model);
    const base = relay.bind(call, "codex");
    socket = new NativeSocket(base.replace("http:", "ws:") + "/responses", { headers: Object.fromEntries(relay.localHeaders(new Headers())) });
    const done = new Promise<void>((resolve, reject) => {
      socket!.onopen = () => socket!.send('{"type":"response.create","model":"gpt-5","input":[]}');
      socket!.onmessage = (event) => { if (String(event.data).includes("response.completed")) resolve(); };
      socket!.onerror = () => reject(new Error("Fixture upgrade failed."));
    });
    await began.promise;
    runtime.setAccountEnabled("a", false);
    gate.resolve();
    await done;
    await until(() => closed.includes("a") && call.inFlight === 0);
    expect(handshakes).toEqual(["a", "b"]);
    expect(frames).toEqual(["b"]);
    expect(call.outcome).toBe("success");
  } finally { gate.resolve(); socket?.close(); relay.close(); runtime.dispose(); upstream.stop(true); }
});

test("HTTP15-account bounded exhaustion, genuine quota ownership and exact cached replay have no extra upstream sends", async () => {
  for (const mode of ["exhaust", "quota"] as const) {
    const f = fixture(mode, 15);
    try {
      const op = f.call("child", "generate");
      const response = await f.http(op);
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("native-only");
      const raw = await response.text();
      expect(f.captures.map((item) => item.account)).toEqual(Array.from({ length: 15 }, (_, i) => `Bearer fake-a${i}`));
      const retry = await f.http(op);
      expect(await retry.text()).toBe(raw);
      expect(f.captures).toHaveLength(15);
      expect(f.runtime.router.getAssignedAccount("child")).toBe("a0");
      // Generate is not vetoed by public retry hook; resident replay remains cached.
      expect(f.runtime.retryControl.verify({ sessionID: "child", model, error: { response: { body: raw } } })).toBeUndefined();
      expect(JSON.parse(raw)[CONTROL]).toBeDefined();
      for (const { headers } of f.captures) {
        expect(headers.has(LOCAL_AUTH)).toBe(false);
        expect(headers.get("authorization")).not.toBe("Bearer never-upstream-active");
        expect(headers.get("session-id")).toBe("native-affinity");
      }
    } finally { f.close(); }
  }
});

test("actual loopback WS pre-output429 failover keeps native full frame unchanged, success sticky and primary proof", async () => {
  const f = fixture("failover");
  try {
    const op = f.call("child");
    const result = await f.ws(op);
    await result.done;
    expect(f.captures.map((item) => item.account)).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
    expect(f.captures[0]?.body).toBe(f.captures[1]?.body);
    expect(f.captures[0]?.body).not.toContain("previous_response_id");
    expect(result.received.filter((raw) => JSON.parse(raw).type === "response.created")).toHaveLength(1);
    await until(() => op.entry.inFlight === 0);
    expect(f.runtime.router.getAssignedAccount("child")).toBe("a1");
    result.socket.close();
    f.mode("quota");
    const failed = f.call("child", "compaction");
    const wire = await f.ws(failed);
    await wire.done;
    const raw = wire.received.at(-1)!;
    expect(f.runtime.retryControl.verify({ sessionID: "child", model, error: { response: { body: raw } } })?.failure.kind).toBe("compaction");
    const sends = f.captures.length;
    wire.socket.send('{"type":"response.create","input":[]}');
    await until(() => wire.received.length === 2);
    expect(f.captures).toHaveLength(sends);
    wire.socket.close();
  } finally { f.close(); }
});

test("true SSE streaming escapes before terminal; no premature commit, post-output429 never rotates", async () => {
  for (const mode of ["stream", "post"] as const) {
    const f = fixture(mode);
    try {
      const op = f.call();
      const response = await f.http(op);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("response.created");
      let text = new TextDecoder().decode(first.value);
      while (!text.includes("response.output_text.delta")) text += new TextDecoder().decode((await reader.read()).value);
      expect(f.runtime.router.getAssignedAccount("s")).toBe("a0");
      expect(op.entry.outcome).toBe("new");
      f.gate.resolve();
      for (;;) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
      await until(() => op.entry.inFlight === 0);
      expect(f.captures).toHaveLength(1);
      if (mode === "post") {
        const final = text.split("data: ").filter((value) => value.includes(CONTROL)).at(-1)!.trim();
        expect(f.runtime.retryControl.verify({ sessionID: "s", model, error: { response: { body: final } } })).toBeDefined();
        expect(op.entry.outcome).toBe("failure");
      } else expect(op.entry.outcome).toBe("success");
    } finally { f.close(); }
  }
});

test("WS text/tool output followed by429 is a defensive final stop; no resends", async () => {
  for (const mode of ["post", "tool"] as const) {
    const f = fixture(mode);
    try {
      const op = f.call();
      const result = await f.ws(op);
      await until(() => result.received.some((raw) => raw.includes(mode === "tool" ? "function_call" : "output_text.delta")));
      expect(op.entry.outcome).toBe("new");
      f.gate.resolve();
      await result.done;
      await until(() => op.entry.inFlight === 0);
      expect(f.captures).toHaveLength(1);
      expect(op.entry.outcome).toBe("failure");
      expect(f.runtime.retryControl.verify({ sessionID: "s", model,
        error: { response: { body: result.received.at(-1)! } } })).toBeDefined();
      result.socket.close();
    } finally { f.close(); }
  }
});

test("native local parser consumes relay SSE through actual published OpenAI model, no custom factory installed", async () => {
  const f = fixture("failover");
  try {
    const op = f.call();
    // Test-local native model only. Production NEVER returns this constructor to HOST.
    const native = nativeModel("gpt-5", { apiKey: "local-client", baseURL: op.base });
    const request = ai.request({ model: native, prompt: "synthetic fixture", http: { headers: Object.fromEntries(op.headers),
      fetch: ((input, init) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
        if (url.origin !== f.relay.origin) throw new Error("No external test fetch");
        const headers = f.relay.localHeaders(new Headers(init?.headers));
        return fetch(input, { ...init, headers });
      }) as typeof fetch } });
    const received = await Effect.runPromise(ai.stream(request).pipe(Stream.runCollect, Effect.provide(AI.fetchLayer)));
    expect(received.some((event) => event.type === "text-delta")).toBe(true);
    expect(received.some((event) => event.type === "finish")).toBe(true);
    expect(f.runtime.router.getAssignedAccount("s")).toBe("a1");
  } finally { f.close(); }
});

test("separate endpoint/trigger compaction and same-capability successful nudge begin fresh bounded exchanges", async () => {
  const f = fixture("failover");
  try {
    const op = f.call("s", "compaction");
    expect(await (await f.http(op, true)).text()).toBe(compactBody);
    expect(f.runtime.router.getAssignedAccount("s")).toBe("a1");
    f.mode("success");
    await (await f.http(op)).text(); // ordinary native summary nudge is HTTP
    expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0", "Bearer fake-a1", "Bearer fake-a1"]);
    const trigger = f.call("trigger", "compaction");
    const result = await f.ws(trigger, '{"type":"response.create","input":[{"type":"compaction_trigger"}]}');
    await result.done;
    expect(trigger.entry.outcome).toBe("success");
    result.socket.close();
  } finally { f.close(); }
});

test("malformed/truncated/incomplete/numeric200 never commit, non429 text does not rotate", async () => {
  for (const mode of ["malformed", "truncated", "incomplete", "non429"] as const) {
    const f = fixture(mode);
    try {
      const op = f.call();
      try { await (await f.http(op)).text(); } catch {}
      await until(() => op.entry.inFlight === 0);
      expect(op.entry.outcome).not.toBe("success");
      expect(f.captures).toHaveLength(1);
      expect(op.entry.exhaustion).toBeUndefined();
    } finally { f.close(); }
  }
  const state = new ResponseLifecycle();
  state.observe(wireEvent(JSON.stringify(events()[0])));
  state.observe(wireEvent(JSON.stringify({ type: "response.completed", response: { id: "wrong", status: "completed", output: [] } })));
  expect(state.success).toBe(false);
  expect(await compactSuccess('{"object":"response.compaction","output":[]}')).toBe(false);
});

test("pre-handoff SSE collision/oversized setup cancel suspended reader before releasing ownership", async () => {
  for (const mode of ["collision", "oversized"] as const) {
    const runtime = new RouterRuntime();
    runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
    let cancelled = 0, sends = 0;
    let upstreamBody!: ReadableStream<Uint8Array>;
    const relay = new SessionRelay(runtime, {
      headers: async (_id, _family, source) => upstreamHeaders(source),
      fetch: async () => {
        sends++;
        const frame = mode === "collision" ? { ...events()[0], [CONTROL]: "collision" } :
          { ...events()[0], padding: "x".repeat(300_000) };
        upstreamBody = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode(sse([frame]))),
          cancel: () => { cancelled++; },
        });
        return new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      const call = runtime.begin("aux", "generate", model);
      const base = relay.bind(call, "codex");
      const response = await relay.respondHTTP(new Request(`${base}/responses`, {
        method: "POST", headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}',
      }));
      expect(response.status).toBe(502);
      expect(cancelled).toBe(1);
      expect(upstreamBody.locked).toBe(false);
      expect(call.inFlight).toBe(0);
      expect(call.aborts.size).toBe(0);
      expect(call.outcome).toBe("failure");
      expect(runtime.router.getAssignedAccount("aux")).toBe("a");
      expect(sends).toBe(1);
      await response.body?.cancel();
    } finally { relay.close(); runtime.dispose(); }
  }
});

test("unexpected non-SSE 2xx stays pending/cancellable and preserves original bytes when complete", async () => {
  for (const interrupt of [false, true]) {
    const runtime = new RouterRuntime();
    runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
    const began = deferred();
    let cancelled = 0, sends = 0, settled = false;
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const bytes = new Uint8Array([0, 255, 128, 65]);
    const relay = new SessionRelay(runtime, {
      headers: async (_id, _family, headers) => upstreamHeaders(headers),
      fetch: async () => {
        sends++;
        return new Response(new ReadableStream<Uint8Array>({
          start: (controller) => { source = controller; began.resolve(); },
          cancel: () => { cancelled++; },
        }), { status: 201, headers: { "content-type": "application/octet-stream", "x-fixture": "preserved" } });
      },
    });
    try {
      const call = runtime.begin("aux", "generate", model);
      const base = relay.bind(call, "codex");
      const abort = new AbortController();
      const pending = relay.respondHTTP(new Request(`${base}/responses`, {
        method: "POST", headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}',
      }), abort.signal).then((response) => { settled = true; return response; });
      await began.promise;
      await Bun.sleep(2);
      expect(settled).toBe(false);
      expect(call.inFlight).toBe(1);
      if (interrupt) abort.abort();
      else { source.enqueue(bytes); source.close(); }
      const response = await pending;
      expect(response.status).toBe(interrupt ? 502 : 201);
      if (interrupt) {
        expect(cancelled).toBe(1);
        expect(call.cancelled).toBe(true);
      } else {
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
        expect(response.headers.get("x-fixture")).toBe("preserved");
        expect(response.headers.get("content-type")).toBe("application/octet-stream");
      }
      expect(call.inFlight).toBe(0);
      expect(call.aborts.size).toBe(0);
      expect(call.outcome).toBe("failure");
      expect(runtime.router.getAssignedAccount("aux")).toBe("a");
      expect(sends).toBe(1);
      await response.body?.cancel().catch(() => {});
    } finally { relay.close(); runtime.dispose(); }
  }
});

test("compact whole native endpoint validation rejects garbage siblings/usage; valid alternate commits with original wire", async () => {
  const valid = JSON.parse(compactBody);
  for (const body of [
    compactBody,
    JSON.stringify({ ...valid, output: [...valid.output, { type: "garbage" }] }),
    JSON.stringify({ ...valid, usage: "malformed-usage-object" }),
    JSON.stringify({ ...valid, usage: { input_tokens_details: "malformed-details-object" } }),
  ]) {
    const runtime = new RouterRuntime();
    runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
    const sends: string[] = [];
    const relay = new SessionRelay(runtime, {
      headers: async (id, _family, headers) => { sends.push(id); return upstreamHeaders(headers); },
      fetch: async () => sends.length === 1 ? new Response(throttle, { status: 429 }) :
        new Response(body, { headers: { "content-type": "application/json" } }),
    });
    try {
      const call = runtime.begin("aux", "compaction", model);
      const base = relay.bind(call, "codex");
      const response = await relay.respondHTTP(new Request(`${base}/responses/compact`, {
        method: "POST", headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}',
      }));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(body);
      expect(sends).toEqual(["a", "b"]);
      expect(call.outcome).toBe(body === compactBody ? "success" : "failure");
      expect(runtime.router.getAssignedAccount("aux")).toBe(body === compactBody ? "b" : "a");
      expect(call.inFlight).toBe(0);
    } finally { relay.close(); runtime.dispose(); }
  }
});

test("same auxiliary handle retains A429 progress across B500 native retry, successful nudge is fresh", async () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }, { id: "c", index: 2 }]);
  const sends: string[] = [];
  let succeed = false;
  const relay = new SessionRelay(runtime, {
    headers: async (id, _family, headers) => { sends.push(id); return upstreamHeaders(headers); },
    fetch: async () => sends.at(-1) === "a" ? new Response(throttle, { status: 429 }) :
      succeed ? new Response(compactBody) : new Response("native failure", { status: 500 }),
  });
  try {
    const call = runtime.begin("aux", "compaction", model);
    const base = relay.bind(call, "codex");
    const request = () => new Request(`${base}/responses/compact`, {
      method: "POST", headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}',
    });
    for (let i = 0; i < 2; i++) {
      const response = await relay.respondHTTP(request());
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("native failure");
    }
    expect(sends).toEqual(["a", "b", "b"]); // no A replay or C rotation on B500
    expect(runtime.router.getAssignedAccount("aux")).toBe("a");
    succeed = true;
    await (await relay.respondHTTP(request())).text();
    expect(call.outcome).toBe("success");
    expect(runtime.router.getAssignedAccount("aux")).toBe("b");
    await (await relay.respondHTTP(request())).text();
    expect(sends).toEqual(["a", "b", "b", "b", "b"]);
    expect([...call.limited]).toEqual([]); // fresh success -> nudge operation
    expect([...call.tried]).toEqual(["b"]);
    expect(call.outcome).toBe("success");
  } finally { relay.close(); runtime.dispose(); }
});

test("local security rejects guessed auth/path/context, redirects and marker collisions without credential leakage", async () => {
  const f = fixture();
  try {
    const op = f.call();
    expect((await fetch(`${op.base}/responses`, { method: "POST", body: "{}" })).status).toBe(403);
    expect((await fetch(`${op.base}/responses?target=https://evil.invalid`, { method: "POST", headers: op.headers, body: "{}" })).status).toBe(403);
    expect((await fetch(`${op.base}/other`, { method: "POST", headers: op.headers, body: "{}" })).status).toBe(403);
    expect(f.relay.binding(`${op.base}/responses`, "other", model, "primary")).toBeUndefined();
    expect(f.relay.binding(`${op.base}/responses`, "s", { ...model, variant: "other" }, "primary")).toBeUndefined();
    expect(f.captures).toHaveLength(0);
    f.mode("redirect");
    expect((await f.http(op)).status).toBe(502);
    expect(f.captures).toHaveLength(1);
    f.mode("collision");
    expect((await f.http(op)).status).toBe(502);
    expect(f.captures).toHaveLength(2);
    expect(op.entry.exhaustion).toBeUndefined();
  } finally { f.close(); }
});

test("cancelled/evicted operations never reopen and disposal closes listeners/upstreams", async () => {
  const f = fixture("stream", 3, 1);
  const op = f.call();
  try {
    const controller = new AbortController();
    const response = await f.http(op, false, controller.signal);
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => {});
    await until(() => op.entry.inFlight === 0);
    expect(op.entry.cancelled).toBe(true);
    f.gate.resolve();
    const sends = f.captures.length;
    expect((await f.http(op)).status).toBe(409);
    f.call("new", "generate");
    expect((await f.http(op)).status).toBe(403);
    expect(f.captures).toHaveLength(sends);
  } finally { f.close(); }
});

test("concurrent sessions/kinds use independent loops; CAS rejects stale successful exchange", async () => {
  const f = fixture("stream");
  try {
    const parent = f.call("parent");
    const child = f.call("child");
    const nested = f.call("nested");
    expect([parent, child, nested].map((op) => op.entry.routing.candidates[0])).toEqual(["a0", "a1", "a2"]);
    const compact = f.call("child", "compaction");
    const one = await f.http(child);
    const two = await f.http(compact);
    expect((await f.http(child)).status).toBe(409); // same capability active, no sends
    const accepted = f.runtime.router.begin("child");
    expect(f.runtime.router.commit(accepted, "a2")).toBe(true);
    f.gate.resolve();
    await Promise.all([one.text(), two.text()]);
    await until(() => child.entry.inFlight === 0 && compact.entry.inFlight === 0);
    expect(f.runtime.router.getAssignedAccount("child")).toBe("a2");
    expect(f.captures).toHaveLength(2);
  } finally { f.close(); }
});

test("pre-host WS refusal leaves unentered model send loop for same-capability HTTP fallback", async () => {
  const f = fixture("refuse");
  try {
    const op = f.call();
    const socket = await f.ws(op);
    await socket.done;
    expect(f.handshakes).toHaveLength(1); // real loopback NETWORK handshake, not model inference
    expect(f.captures).toHaveLength(0);
    await (await f.http(op)).text();
    expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
    expect(f.runtime.router.getAssignedAccount("s")).toBe("a1");
  } finally { f.close(); }
});

test("post-accept candidate connection failure closes infrastructure exchange; no further rotation or sticky commit", async () => {
  const f = fixture("candidate-connect-fail");
  try {
    const op = f.call();
    const result = await f.ws(op);
    await result.done;
    await until(() => op.entry.inFlight === 0);
    expect(result.failure()).toBe("closed");
    expect(f.handshakes).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
    expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0"]);
    expect(op.entry.exhaustion).toBeUndefined(); // no fabricated provider429
    expect(op.entry.outcome).toBe("failure");
    expect(f.runtime.router.getAssignedAccount("s")).toBe("a0");
  } finally { f.close(); }
});

test("decoded upstream gzip SSE/429 strips encoding/length and named hop headers without full-stream buffering", async () => {
  for (const mode of ["gzip", "gzip429"] as const) {
    const f = fixture(mode, 2);
    try {
      const op = f.call();
      const response = await f.http(op);
      const raw = await response.text();
      expect(response.headers.has("content-encoding")).toBe(false);
      expect(response.headers.has("x-fixture-hop")).toBe(false);
      if (response.headers.has("content-length")) expect(Number(response.headers.get("content-length"))).toBe(Buffer.byteLength(raw));
      if (mode === "gzip") {
        expect(raw).toContain("response.output_text.delta");
        await until(() => op.entry.inFlight === 0);
        expect(op.entry.outcome).toBe("success");
      } else {
        expect(response.status).toBe(429);
        expect(JSON.parse(raw).status).toBe(429);
        expect(f.runtime.retryControl.verify({ sessionID: "s", model, error: { response: { body: raw } } })?.originalBody).toBe(throttle);
      }
    } finally { f.close(); }
  }
});

test("built-in upstream WebSocket redirect refuses rather than forwarding selected credentials", async () => {
  let targetHits = 0;
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: () => { targetHits++; return new Response("must not follow", { status: 400 }); } });
  const source = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(null, { status: 302, headers: { location: target.url.href } }) });
  try {
    const socket = new NativeSocket(source.url.href.replace("http:", "ws:"), { headers: { authorization: "Bearer fake-selected" } });
    await new Promise<void>((resolve) => {
      socket.onerror = () => resolve();
      socket.onclose = () => resolve();
      socket.onopen = () => { socket.close(); resolve(); };
    });
    socket.close();
    expect(targetHits).toBe(0);
  } finally { source.stop(true); target.stop(true); }
});

test("ordinary/custom @options/hosted/reasoning native alternate success commits using public step validation", async () => {
  for (const mode of ["function-valid", "custom-valid", "hosted-valid", "reasoning-valid"] as const) {
    for (const transport of ["http", "ws"] as const) {
      const f = fixture(mode);
      try {
        const op = f.call();
        if (transport === "http") await (await f.http(op)).text();
        else {
          const result = await f.ws(op);
          await result.done;
          result.socket.close();
        }
        await until(() => op.entry.inFlight === 0);
        expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
        expect(op.entry.outcome).toBe("success");
        expect(f.runtime.router.getAssignedAccount("s")).toBe("a1");
      } finally { f.close(); }
    }
  }
});

test("native malformed function arguments cannot commit a numeric200 completed-looking lifecycle", async () => {
  for (const transport of ["http", "ws"] as const) {
    const f = fixture("bad-tool");
    try {
      const op = f.call();
      if (transport === "http") await (await f.http(op)).text();
      else {
        const result = await f.ws(op);
        await result.done;
        result.socket.close();
      }
      await until(() => op.entry.inFlight === 0);
      expect(op.entry.outcome).toBe("failure");
      expect(f.captures).toHaveLength(1);
    } finally { f.close(); }
  }
});

test("pre-output SSE429 hides abandoned setup; cached post-output SSE error preserves data framing with zero resend", async () => {
  const before = fixture("sse429");
  try {
    const op = before.call();
    const raw = await (await before.http(op)).text();
    expect(raw.match(/"type":"response.created"/g)).toHaveLength(1);
    expect(before.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0", "Bearer fake-a1"]);
    expect(before.runtime.router.getAssignedAccount("s")).toBe("a1");
  } finally { before.close(); }
  const after = fixture("post");
  try {
    const op = after.call("s", "generate");
    const response = await after.http(op);
    after.gate.resolve();
    const raw = await response.text();
    await until(() => op.entry.inFlight === 0);
    const final = raw.split("data: ").filter((value) => value.includes(CONTROL)).at(-1)!.trim();
    const cached = await after.http(op);
    expect(cached.status).toBe(200);
    expect(await cached.text()).toBe(`data: ${final}\n\n`);
    expect(after.captures).toHaveLength(1);
  } finally { after.close(); }
});

test("unsupported history continuation/internal marker injection fails before upstream; encoded native bytes remain unchanged", async () => {
  const f = fixture();
  try {
    const op = f.call();
    for (const body of [
      { model: "gpt-5", input: [], previous_response_id: "other-account" },
      { model: "gpt-5", input: [], [CONTROL]: "must-not-forward" },
    ]) {
      const result = await fetch(`${op.base}/responses`, { method: "POST", headers: op.headers, body: JSON.stringify(body) });
      expect(result.status).toBe(409);
    }
    expect(f.captures).toHaveLength(0);
    const raw = JSON.stringify({ model: "gpt-5", input: [{ role: "user", content: "untouched" }] });
    const body = Bun.gzipSync(raw);
    const response = await fetch(`${op.base}/responses`, { method: "POST",
      headers: { ...Object.fromEntries(op.headers), "content-encoding": "gzip" }, body });
    await response.text();
    expect(f.captures).toHaveLength(1);
    expect(f.captures[0]?.headers.get("content-encoding")).toBe("gzip");
    // Fake upstream req.text sees encoded bytes; compare lossless decoded fixture
    // on the original gzip body: relay did not rewrite or re-encode the payload.
    expect(f.captures[0]?.body).toBe(new TextDecoder().decode(body));
  } finally { f.close(); }
});

test("WS absent-status exact nested rate/account codes exhaust once/account and preserve original wire/proof", async () => {
  for (const frame of [
    { type: "error", error: { code: "rate_limit_exceeded", message: "native" } },
    { type: "error", code: "rate_limit_error", message: "native" },
    { type: "error", error: { code: "too_many_requests", message: "native" } },
    { type: "response.failed", response: { id: "resp", status: "failed", error: { code: "insufficient_quota", message: "native" } } },
  ]) {
    const f = fixture("exhaust", 3);
    f.setWire(frame);
    try {
      const op = f.call();
      const result = await f.ws(op);
      await result.done;
      const final = result.received.at(-1)!;
      const stripped = JSON.parse(final);
      delete stripped[CONTROL];
      expect(stripped).toEqual(frame); // no synthetic numeric status
      expect(f.captures.map(({ account }) => account)).toEqual(["Bearer fake-a0", "Bearer fake-a1", "Bearer fake-a2"]);
      const proof = f.runtime.retryControl.verify({ sessionID: "s", model, error: { response: { body: final } } });
      expect(JSON.parse(proof!.originalBody)).toEqual(frame);
      expect(f.runtime.router.getAssignedAccount("s")).toBe("a0");
      result.socket.send('{"type":"response.create","input":[]}');
      await until(() => result.received.length === 2);
      expect(f.captures).toHaveLength(3);
      result.socket.close();
    } finally { f.close(); }
  }
});

test("WS conflicting status400/text/substrings/code precedence never rotate; malformed evidence fails closed", async () => {
  for (const frame of [
    { type: "error", status: 400, code: "rate_limit_exceeded", message: "native" },
    { type: "error", status_code: 500, error: { code: "insufficient_quota" } },
    { type: "error", message: "429 rate limit exceeded usage limit reached" },
    { type: "error", code: "x_rate_limit_exceeded" },
    { type: "error", code: "rate_limit_exceeded_extra" },
    { type: "error", code: "invalid_request", error: { code: "rate_limit_exceeded" } },
    { type: "error", error: {}, response: { error: { code: "rate_limit_exceeded" } } },
  ]) {
    const f = fixture("exhaust", 3);
    f.setWire(frame);
    try {
      const op = f.call();
      const result = await f.ws(op);
      await result.done;
      expect(f.captures).toHaveLength(1);
      expect(JSON.parse(result.received.at(-1)!)).toEqual(frame);
      expect(op.entry.exhaustion).toBeUndefined();
      result.socket.close();
    } finally { f.close(); }
  }
  for (const frame of [
    { type: "error", status: 429, status_code: 400, code: "rate_limit_exceeded" },
    { type: "error", status: "429", code: "rate_limit_exceeded" },
    { type: "error", code: 429, error: { code: "rate_limit_exceeded" } },
  ]) expect(() => wsLimit(frame)).toThrow();
  const f = fixture("exhaust", 3);
  f.setWire({ type: "error", status: 429, status_code: 400, code: "rate_limit_exceeded" });
  try {
    const op = f.call();
    const result = await f.ws(op);
    await result.done;
    expect(result.failure()).toBe("closed");
    expect(f.captures).toHaveLength(1);
    expect(op.entry.exhaustion).toBeUndefined();
  } finally { f.close(); }
  expect(() => wireEvent(JSON.stringify({ type: "error", status: 429, [CONTROL]: "hostile" }))).toThrow("collision");
});

test("same in-process authenticated handler is pull-driven: unread handoff cannot advance/commit, cancel closes it", async () => {
  const f = fixture("post");
  try {
    const op = f.call("aux", "generate");
    const request = new Request(`${op.base}/responses`, { method: "POST", headers: op.headers,
      body: '{"model":"gpt-5","input":[]}' });
    const response = await f.relay.respondHTTP(request);
    expect(response.status).toBe(200);
    expect(op.entry.inFlight).toBe(1);
    f.gate.resolve(); // upstream now emits terminal429; NO reader ever acquired
    await Bun.sleep(15);
    expect(f.captures).toHaveLength(1);
    expect(op.entry.outcome).toBe("new");
    expect(op.entry.exhaustion).toBeUndefined();
    expect(f.runtime.router.getAssignedAccount("aux")).toBe("a0");
    await response.body!.cancel();
    await until(() => op.entry.inFlight === 0);
    expect(op.entry.cancelled).toBe(true);
    expect(op.entry.outcome).toBe("failure");
    expect((await f.relay.respondHTTP(new Request(`${op.base}/responses`, { method: "POST", headers: op.headers,
      body: '{"model":"gpt-5","input":[]}' }))).status).toBe(409);
    expect(f.captures).toHaveLength(1);
  } finally { f.close(); }
});

test("in-process pending error/endpoint body reads honor invocation abort, before any returned Response/sticky commit", async () => {
  for (const compact of [false, true]) {
    const runtime = new RouterRuntime();
    runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
    const gate = deferred();
    let sends = 0, bodyCancelled = 0;
    const relay = new SessionRelay(runtime, {
      headers: async (_id, _family, source) => upstreamHeaders(source),
      // No network at all: deliberate fetch stub whose body requires explicit
      // reader.cancel, rather than relying on implicit global fetch behavior.
      fetch: async () => {
        sends++;
        return new Response(new ReadableStream<Uint8Array>({
          start: () => { gate.resolve(); },
          cancel: () => { bodyCancelled++; },
        }), { status: compact ? 200 : 429 });
      },
    });
    try {
      const call = runtime.begin("aux", compact ? "compaction" : "generate", model);
      const base = relay.bind(call, "codex");
      const request = new Request(`${base}/responses${compact ? "/compact" : ""}`, { method: "POST",
        headers: relay.localHeaders(new Headers()), body: '{"model":"gpt-5","input":[]}' });
      const abort = new AbortController();
      const result = relay.respondHTTP(request, abort.signal);
      await gate.promise;
      abort.abort();
      const response = await result;
      await response.body?.cancel();
      expect(request.signal.aborted).toBe(false);
      expect(bodyCancelled).toBe(1);
      expect(sends).toBe(1);
      expect(call.cancelled).toBe(true);
      expect(call.inFlight).toBe(0);
      expect(call.outcome).toBe("failure");
      expect(runtime.router.getAssignedAccount("aux")).toBe("a");
    } finally { relay.close(); runtime.dispose(); }
  }
});
