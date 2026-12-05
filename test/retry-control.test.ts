import { expect, test } from "bun:test";
import { CONTROL, ORIGINAL, RetryControl, type ManagedFailure } from "../src/retry-control";
import { RouterRuntime } from "../src/runtime";

const failure: ManagedFailure = {
  sessionID: "session", model: { providerID: "openai", id: "model", variant: "high" },
  kind: "primary", handle: "operation",
};
const context = (body: string) => ({ sessionID: failure.sessionID, model: failure.model,
  error: { response: { body } } });

test("wire seal preserves structured error fields and exact original diagnostic text", () => {
  const control = new RetryControl("runtime");
  for (const original of [
    '{"error":{"code":"rate_limit_exceeded","message":"Native throttle","type":"rate_limit_error"}}',
    '{"type":"error","status":429,"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Native quota"}}',
    '{"type":"error","status_code":429,"code":"subscription_sharing_workplace_individual_usage_limit_exceeded","message":"quota"}',
  ]) {
    const sealed = control.seal(original, failure, "https://api.openai.com/v1/responses");
    const wire = JSON.parse(sealed);
    const token = wire[CONTROL];
    expect(token).toMatch(/^[0-9a-f]+\.[0-9a-f]{64}$/);
    delete wire[CONTROL];
    expect(wire).toEqual(JSON.parse(original));
    expect(control.verify(context(sealed))?.originalBody).toBe(original);
    expect(control.verify(context(sealed))).toBeDefined(); // no consume-cache
    // Native body.includes-based special code normalization remains visible.
    expect(sealed.includes("subscription_sharing")).toBe(original.includes("subscription_sharing"));
  }
});

test("nonJSON diagnostics preserve full raw bytes and native display fallback; rare category drift remains explicit", () => {
  const control = new RetryControl("runtime");
  for (const original of ["", "plain429", "<html>gateway</html>", "🧭\nraw", "\ud800",
    "x".repeat(2050) + " insufficient\nquota"]) {
    const sealed = control.seal(original, failure, "https://api.openai.com/v1/responses");
    const wire = JSON.parse(sealed);
    expect(wire[ORIGINAL]).toBe(original);
    expect(typeof wire.message).toBe("string");
    expect(control.verify(context(sealed))?.originalBody).toBe(original);
    // Do not claim arbitrary classifier parity: raw newlines become JSON escapes.
    if (original.endsWith("insufficient\nquota")) {
      expect(sealed).not.toContain("insufficient\nquota");
      expect(sealed).toContain("insufficient\\nquota");
    }
  }
});

test("context/payload/tamper/collision/runtime checks fail closed, no normalized category/status inference", () => {
  const control = new RetryControl("runtime");
  const sealed = control.seal('{"type":"error","status":429,"message":"usage limit reached"}', failure, "https://api.openai.com/v1/responses");
  const valid = context(sealed);
  // quota and WS errors have no normalized status: verification owns signed wire.
  expect(control.verify(valid)).toBeDefined();
  expect(control.verify({ ...valid, sessionID: "other" })).toBeUndefined();
  expect(control.verify({ ...valid, model: { ...valid.model, id: "other" } })).toBeUndefined();
  expect(control.verify({ ...valid, model: { ...valid.model, providerID: "foreign" } })).toBeUndefined();
  expect(control.verify({ ...valid, model: { ...valid.model, variant: "low" } })).toBeUndefined();
  expect(control.verify({ ...valid, model: { providerID: "openai", id: "model" } })).toBeUndefined();
  expect(control.verify(context(sealed.replace("usage limit", "other limit")))).toBeUndefined();
  const wire = JSON.parse(sealed);
  wire[CONTROL] = wire[CONTROL].replace(/\.[0-9a-f]/, ".z");
  expect(control.verify(context(JSON.stringify(wire)))).toBeUndefined();
  expect(new RetryControl("runtime").verify(valid)).toBeUndefined();
  expect(new RetryControl("other").verify(valid)).toBeUndefined();
  for (const key of [CONTROL, ORIGINAL]) {
    expect(() => control.seal(JSON.stringify({ [key]: "hostile" }), failure,
      "https://api.openai.com/v1/responses")).toThrow("collision");
  }
  for (const kind of ["generate", "title"] as const) {
    expect(control.verify(context(control.seal("raw", { ...failure, kind },
      "https://api.openai.com/v1/responses")))).toBeUndefined();
  }
  control.dispose();
  expect(control.verify(valid)).toBeUndefined();
});

test("independent primary/compaction proof is valid after eviction and ten transient retries", () => {
  const runtime = new RouterRuntime(1);
  runtime.setAccounts([{ id: "a", index: 0 }]);
  const call = runtime.begin(failure.sessionID, "compaction", failure.model);
  for (let i = 0; i < 10; i++) runtime.end(runtime.enter(call));
  const operation = runtime.enter(call);
  const sealed = runtime.retryControl.seal("raw", { ...failure, kind: "compaction", handle: call.handle },
    "https://api.openai.com/v1/responses");
  runtime.retain(operation, { wire: sealed });
  runtime.end(operation);
  runtime.begin("other", "generate");
  expect(runtime.lookup(call.handle)).toBeUndefined();
  expect(runtime.retryControl.verify(context(sealed))?.failure.kind).toBe("compaction");
  expect(runtime.retryControl.verify(context(sealed))).toBeDefined();
  expect(runtime.retryControl.verify(context("raw"))).toBeUndefined();
});
