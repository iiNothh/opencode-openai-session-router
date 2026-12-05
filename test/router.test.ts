import { describe, expect, test } from "bun:test";
import { NoAccountsError, SessionRouter } from "../src/router";

const limited = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 429;

describe("session routing", () => {
  test("CAS rejects stale concurrent completions, including a same-account completion", () => {
    const router = new SessionRouter(["a", "b", "c"]);
    const old = router.begin("s");
    const newer = router.begin("s");
    expect(router.commit(newer, "b")).toBe(true);
    expect(router.commit(old, "c")).toBe(false);
    expect(router.getAssignedAccount("s")).toBe("b");
    const stale = router.begin("s");
    expect(router.commit(router.begin("s"), "b")).toBe(true);
    expect(router.commit(stale, "c")).toBe(false);
  });

  test("CAS never revives removed/recreated sessions or removed accounts", () => {
    const router = new SessionRouter(["a", "b"]);
    const old = router.begin("s");
    router.removeSession("s");
    router.begin("s");
    expect(router.commit(old, "a")).toBe(false);
    const current = router.begin("s");
    router.setAccounts(["a"]);
    expect(router.commit(current, "b")).toBe(false);
  });

  test("a large pool has no retry-budget limit and attempts each identity once", async () => {
    const accounts = Array.from({ length: 15 }, (_, i) => `account-${i}`);
    const router = new SessionRouter(accounts);
    const calls: string[] = [];
    await expect(router.run("nested-child", (id) => {
      calls.push(id);
      throw { status: 429 };
    }, limited)).rejects.toEqual({ status: 429 });
    expect(calls).toEqual(accounts);
    expect(router.getAssignedAccount("nested-child")).toBe(accounts[0]);
  });

  test("distinct sessions, including subagents, allocate round-robin and remain sticky", () => {
    const router = new SessionRouter(["a", "b", "c"]);
    expect(router.getCandidates("parent")).toEqual(["a", "b", "c"]);
    expect(router.getCandidates("parent")).toEqual(["a", "b", "c"]);
    expect(router.getCandidates("subagent-1")).toEqual(["b", "c", "a"]);
    expect(router.getCandidates("subagent-2")).toEqual(["c", "a", "b"]);
    expect(router.getCandidates("other")).toEqual(["a", "b", "c"]);
  });

  test("429 retries cyclic candidates and changes assignment only after success", async () => {
    const router = new SessionRouter(["a", "b", "c"]);
    router.getCandidates("first");
    const calls: string[] = [];
    const result = await router.run("second", (accountId) => {
      calls.push(accountId);
      expect(router.getAssignedAccount("second")).toBe("b");
      if (accountId !== "a") throw { status: 429 };
      return "success";
    }, limited);
    expect(result).toBe("success");
    expect(calls).toEqual(["b", "c", "a"]);
    expect(router.getAssignedAccount("second")).toBe("a");
    expect(router.getCandidates("second")).toEqual(["a", "b", "c"]);
    // Failover does not advance the new-session allocation cursor.
    expect(router.getCandidates("third")).toEqual(["c", "a", "b"]);
  });

  test("exhaustion tries each account once, preserves assignment and throws the last error", async () => {
    const router = new SessionRouter(["a", "b", "c"]);
    const errors = [{ status: 429 }, { status: 429 }, { status: 429 }];
    const calls: string[] = [];
    await expect(router.run("s", (id) => {
      calls.push(id);
      throw errors[calls.length - 1];
    }, limited)).rejects.toBe(errors[2]);
    expect(calls).toEqual(["a", "b", "c"]);
    expect(router.getAssignedAccount("s")).toBe("a");

    // No failure state blocks either this session or another session.
    expect(await router.run("s", (id) => id, limited)).toBe("a");
    expect(await router.run("other", (id) => id, limited)).toBe("b");
  });

  test("non-rate-limit errors stop immediately without reassignment", async () => {
    const router = new SessionRouter(["a", "b", "c"]);
    const failure = { status: 500 };
    const calls: string[] = [];
    await expect(router.run("s", (id) => {
      calls.push(id);
      throw id === "a" ? { status: 429 } : failure;
    }, limited)).rejects.toBe(failure);
    expect(calls).toEqual(["a", "b"]);
    expect(router.getAssignedAccount("s")).toBe("a");
  });

  test("one account is attempted once per request and can be retried next request", async () => {
    const router = new SessionRouter(["only"]);
    let calls = 0;
    const failure = { status: 429 };
    for (let request = 0; request < 2; request++) {
      await expect(router.run("s", () => {
        calls++;
        throw failure;
      }, limited)).rejects.toBe(failure);
    }
    expect(calls).toBe(2);
    expect(router.getAssignedAccount("s")).toBe("only");
  });

  test("empty lists fail explicitly, retain history, and allow later allocations", async () => {
    const router = new SessionRouter([]);
    expect(() => router.getCandidates("s")).toThrow(NoAccountsError);
    let attempted = false;
    await expect(router.run("s", () => { attempted = true; }, limited))
      .rejects.toBeInstanceOf(NoAccountsError);
    expect(attempted).toBe(false);
    router.setAccounts(["a"]);
    expect(router.getCandidates("s")).toEqual(["a"]);
    router.setAccounts([]);
    expect(router.getAssignedAccount("s")).toBe("a");
    router.setAccounts(["b"]);
    expect(router.getCandidates("s")).toEqual(["b"]);
  });

  test("reordering and additions preserve identity and the next allocation", () => {
    const router = new SessionRouter(["a", "b", "c"]);
    router.getCandidates("s");
    router.setAccounts(["c", "a", "b", "d"]);
    expect(router.getCandidates("s")).toEqual(["a", "b", "d", "c"]);
    expect(router.getCandidates("new")).toEqual(["b", "d", "c", "a"]);
    expect(router.getCandidates("another")).toEqual(["d", "c", "a", "b"]);
  });

  test("removals retain history until use and advance to the next surviving identity", () => {
    const router = new SessionRouter(["a", "b", "c", "d"]);
    router.getCandidates("s");
    // Both the assigned account and next allocation account disappear.
    router.setAccounts(["d", "c", "e"]);
    expect(router.getAssignedAccount("s")).toBe("a");
    expect(router.getCandidates("s")).toEqual(["c", "e", "d"]);
    router.setAccounts(["z"]);
    expect(router.getCandidates("s")).toEqual(["z"]);
  });

  test("invalid account updates are rejected without mutating routing state", () => {
    const router = new SessionRouter(["a", "b"]);
    router.getCandidates("s");
    expect(() => router.setAccounts(["a", "a"])).toThrow("unique");
    expect(() => router.setAccounts([""])).toThrow("nonempty");
    expect(router.getCandidates("s")).toEqual(["a", "b"]);
    expect(router.getCandidates("next")).toEqual(["b", "a"]);
  });

  test("in-flight changes skip removals and defer additions until the next request", async () => {
    const router = new SessionRouter(["a", "b", "c"]);
    const calls: string[] = [];
    expect(await router.run("s", async (id) => {
      calls.push(id);
      if (id === "a") {
        router.setAccounts(["a", "c", "d"]);
        throw { status: 429 };
      }
      return id;
    }, limited)).toBe("c");
    expect(calls).toEqual(["a", "c"]);
    expect(router.getCandidates("s")).toEqual(["c", "d", "a"]);
  });

  test("success from an account removed in-flight cannot restore its assignment", async () => {
    const router = new SessionRouter(["a", "b"]);
    expect(await router.run("s", (id) => {
      router.setAccounts(["b"]);
      return id;
    }, limited)).toBe("a");
    expect(router.getAssignedAccount("s")).toBe("a"); // history, not a successful removed-account commit
    expect(router.getCandidates("s")).toEqual(["b"]);
  });
});
