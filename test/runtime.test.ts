import { expect, test } from "bun:test";
import { NoEnabledAccountsError, RouterRuntime } from "../src/runtime";

test("full native indices, committed assignments, and foreign primary display are separate", () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 2 }, { id: "b", index: 7 }]);
  runtime.setPrimaryProvider("parent", true);
  const parent = runtime.begin("parent", "primary");
  expect(runtime.snapshot().assignments).toEqual([{ sessionID: "parent", accountIndex: 2 }]);
  parent.tried.add("a");
  expect(runtime.snapshot().assignments[0]?.accountIndex).toBe(2);
  expect(runtime.commit(parent, "b")).toBe(true);
  expect(runtime.snapshot().assignments[0]?.accountIndex).toBe(7);
  runtime.setPrimaryProvider("parent", false);
  runtime.begin("parent", "title");
  runtime.begin("parent", "compaction");
  expect(runtime.snapshot().assignments[0]?.accountIndex).toBeNull();
  expect(runtime.router.getAssignedAccount("parent")).toBe("b");
  runtime.setPrimaryProvider("parent", true);
  expect(runtime.snapshot().assignments[0]?.accountIndex).toBe(7);
});

test("nested sessions and concurrent auxiliary calls have isolated state", () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }, { id: "c", index: 2 }]);
  const parent = runtime.begin("parent", "primary");
  const child = runtime.begin("child", "primary");
  const nested = runtime.begin("nested", "primary");
  const compact = runtime.begin("child", "compaction");
  const generate = runtime.begin("child", "generate");
  expect([parent, child, nested].map((call) => call.routing.candidates[0])).toEqual(["a", "b", "c"]);
  compact.tried.add("b");
  compact.exhaustion = { error: { status: 429 } };
  expect(generate.tried.size).toBe(0);
  expect(generate.exhaustion).toBeUndefined();
  expect(runtime.lookup(compact.handle)).toBe(compact);
  expect(runtime.commit(compact, "c")).toBe(false);
  expect(runtime.commit(generate, "c")).toBe(true);
  expect(runtime.commit(child, "a")).toBe(false);
});

test("capacity evicts idle exhaustion but never recreates it; teardown invalidates state", () => {
  const runtime = new RouterRuntime(1);
  runtime.setAccounts([{ id: "a", index: 0 }]);
  const call = runtime.begin("s", "primary");
  const error = { status: 429 };
  call.exhaustion = { error };
  expect(runtime.lookup(call.handle)?.exhaustion?.error).toBe(error);
  const next = runtime.begin("s", "generate");
  expect(runtime.lookup(call.handle)).toBeUndefined();
  expect(() => runtime.enter(call)).toThrow("expired");
  runtime.removeSession("s");
  expect(runtime.lookup(next.handle)).toBeUndefined();
  expect(runtime.snapshot().assignments).toEqual([]);
  runtime.dispose();
  expect(() => runtime.begin("s", "primary")).toThrow("disposed");
});

test("snapshots are monotonic, immutable copies and never expose internal identities", () => {
  const runtime = new RouterRuntime();
  const epoch = runtime.snapshot().instanceID;
  expect(epoch).not.toBe(new RouterRuntime().snapshot().instanceID);
  const revisions: number[] = [];
  runtime.subscribe((snapshot) => { revisions.push(snapshot.revision); });
  runtime.setAccounts([{ id: "internal-secret-id", index: 12 }]);
  runtime.setPrimaryProvider("s", true);
  runtime.begin("s", "primary");
  const snapshot = runtime.snapshot();
  expect(JSON.stringify(snapshot)).not.toContain("internal-secret-id");
  expect(snapshot.assignments).toEqual([{ sessionID: "s", accountIndex: 12 }]);
  (snapshot.assignments as unknown[]).pop();
  expect(runtime.snapshot().assignments).toHaveLength(1);
  runtime.setAccounts([{ id: "internal-secret-id", index: 14 }]);
  expect(revisions).toEqual([1, 2, 3]);
  expect(runtime.snapshot().instanceID).toBe(epoch);
  runtime.setAccounts([{ id: "internal-secret-id", index: 14 }]);
  expect(revisions).toEqual([1, 2, 3]);
});

test("only executing entries are protected; success is evicted before older idle failure", () => {
  const runtime = new RouterRuntime(2);
  runtime.setAccounts([{ id: "a", index: 0 }]);
  const failure = runtime.begin("s", "compaction");
  const failedOperation = runtime.enter(failure);
  runtime.retain(failedOperation, { status: 429 });
  runtime.end(failedOperation);
  const success = runtime.begin("s", "generate");
  const successfulOperation = runtime.enter(success);
  runtime.complete(successfulOperation, "a");
  runtime.end(successfulOperation);
  runtime.begin("other", "title");
  expect(runtime.lookup(success.handle)).toBeUndefined();
  expect(runtime.lookup(failure.handle)).toBe(failure);
});

test("all-active capacity rejects before assignment or provider work; cleanup never removes an active primary", () => {
  const runtime = new RouterRuntime(2);
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
  const primary = runtime.begin("parent", "primary");
  const auxiliary = runtime.begin("parent", "generate");
  const first = runtime.enter(primary);
  const second = runtime.enter(auxiliary);
  expect(() => runtime.begin("new", "primary")).toThrow("all entries are executing");
  expect(runtime.router.getAssignedAccount("new")).toBeUndefined();
  runtime.releaseSessionCalls("parent", true);
  expect(runtime.lookup(primary.handle)).toBe(primary);
  runtime.release(primary.handle);
  expect(runtime.lookup(primary.handle)).toBe(primary);
  runtime.end(first);
  runtime.releaseSessionCalls("parent", true);
  expect(runtime.lookup(primary.handle)).toBeUndefined();
  expect(runtime.lookup(auxiliary.handle)).toBe(auxiliary);
  runtime.end(second);
});

test("more than2048 historical auxiliary failures do not permanently exhaust admission", () => {
  const runtime = new RouterRuntime(); // default2048, no special small-capacity approximation
  runtime.setAccounts([{ id: "a", index: 0 }]);
  let firstHandle = "";
  for (let index = 0; index < 2055; index++) {
    const call = runtime.begin("long-lived-session", index % 2 ? "compaction" : "generate");
    if (index === 0) firstHandle = call.handle;
    const operation = runtime.enter(call);
    runtime.retain(operation, { status: 429, index });
    runtime.end(operation);
  }
  expect(runtime.lookup(firstHandle)).toBeUndefined();
  expect(runtime.begin("still-admitted", "title").inFlight).toBe(0);
});
test("enabled policy changes revision/events only, preserving durable history/cursor and admitted completion", () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
  runtime.setPrimaryProvider("s", true);
  const call = runtime.begin("s", "primary");
  const operation = runtime.enter(call);
  const durable = runtime.durableSnapshot();
  const state = runtime.snapshot();
  const events: boolean[] = [];
  let saves = 0;
  runtime.subscribe((snapshot) => { events.push(snapshot.enabled); });
  runtime.subscribeDurable(() => { saves++; });
  expect(state.enabled).toBe(true);
  const disabled = runtime.setEnabled(false);
  expect(disabled).toEqual({ ...state, enabled: false, revision: state.revision + 1 });
  expect(runtime.enabled).toBe(false);
  expect(call.cancelled).toBeUndefined();
  expect(runtime.durableSnapshot()).toEqual(durable);
  expect(saves).toBe(0);
  expect(runtime.setEnabled(false)).toEqual(disabled); // idempotent revision/event
  runtime.complete(operation, "b"); // admitted success/CAS still allowed OFF
  runtime.end(operation);
  expect(runtime.router.getAssignedAccount("s")).toBe("b");
  expect(runtime.snapshot().enabled).toBe(false);
  const before = runtime.snapshot();
  const enabled = runtime.setEnabled(true);
  expect(enabled).toEqual({ ...before, enabled: true, revision: before.revision + 1 });
  expect(runtime.router.state().cursor).toEqual(durable.cursor);
  expect(events).toEqual([false, false, true]);
  expect(saves).toBe(1); // successful alternate, not toggles
  runtime.dispose();
});
test("per-account policy preserves full menu ordinals/history, rejects unknown IDs and defaults additions ON", () => {
  const runtime = new RouterRuntime();
  const all = [{ id: "a", index: 0, label: "OAuth" }, { id: "foreign", index: 1, label: "OAuth Z" },
    { id: "b", index: 2, label: "OpenAI" }];
  runtime.setAccounts([all[0]!, all[2]!], all);
  runtime.setPrimaryProvider("s", true);
  runtime.begin("s", "primary");
  const before = runtime.accountsSnapshot();
  const history = runtime.durableSnapshot().sessions;
  const off = runtime.setAccountEnabled("a", false);
  expect(off.revision).toBe(before.revision + 1);
  expect(off.accounts.map(({ index, enabled }) => [index, enabled])).toEqual([[0, false], [1, true], [2, true]]);
  expect(runtime.durableSnapshot().sessions).toEqual(history);
  expect(runtime.snapshot().assignments).toEqual([{ sessionID: "s", accountIndex: 0 }]);
  expect(runtime.begin("new", "primary").routing.candidates).toEqual(["b"]);
  expect(() => runtime.setAccountEnabled("unknown", false)).toThrow("no longer available");
  runtime.setAccountEnabled("b", false);
  expect(() => runtime.begin("empty", "primary")).toThrow(NoEnabledAccountsError); // foreign is not compatible
  runtime.setAccounts([all[0]!, all[2]!, { id: "new", index: 3 }], [...all, { id: "new", index: 3, label: "Z" }]);
  expect(runtime.begin("added", "primary").routing.candidates).toEqual(["new"]);
  expect(runtime.accountsSnapshot().accounts[3]?.enabled).toBe(true);
  runtime.dispose();
});

test("disabled sent completion finishes without disabled CAS commit; 429 latches survive policy and auxiliary reentry", () => {
  const runtime = new RouterRuntime();
  runtime.setAccounts([{ id: "a", index: 0 }, { id: "b", index: 1 }]);
  const call = runtime.begin("s", "compaction");
  const operation = runtime.enter(call);
  operation.limited.add("a");
  operation.tried.add("a");
  runtime.setAccountEnabled("b", false);
  runtime.complete(operation, "b"); // response sent before disable
  runtime.end(operation);
  expect(call.outcome).toBe("success");
  expect(runtime.router.getAssignedAccount("s")).toBe("a"); // no newly committed disabled alternate
  runtime.setAccountEnabled("b", true);
  // A successful nudge deliberately starts fresh, unlike an unsuccessful retry.
  const nudge = runtime.enter(call);
  expect(nudge.limited.size).toBe(0);
  nudge.limited.add("a");
  runtime.end(nudge);
  runtime.setAccountEnabled("b", false);
  runtime.setAccountEnabled("b", true);
  const retry = runtime.enter(call);
  expect([...retry.limited]).toEqual(["a"]);
  expect(runtime.available("b")).toBe(true);
  runtime.end(retry);
  runtime.dispose();
});

test("owned empty errors distinguish no saved/all disabled/incompatible and fit real WS close reason limit", () => {
  const runtime = new RouterRuntime();
  expect(() => runtime.begin("empty", "primary")).toThrow("No saved OpenAI accounts");
  for (const reason of ["all-disabled", "no-saved", "no-compatible"] as const) {
    const error = new NoEnabledAccountsError(reason);
    expect(error.message).toContain("[opencode-openai-session-router]");
    expect(error.message).toContain("/oai-router-accounts");
    expect(error.message).not.toMatch(/sidebar|\bACC\b/);
    expect(new TextEncoder().encode(error.wireReason).length).toBeLessThanOrEqual(123);
  }
  runtime.dispose();
});
