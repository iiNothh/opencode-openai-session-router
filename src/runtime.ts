import { SessionRouter, type RoutingRequest } from "./router";
import type { AccountsSnapshot, RouterSnapshot } from "./panel-contract";
import { RetryControl, type ModelRef } from "./retry-control";
import type { DurableRouting } from "./persistence";

/** Only pre-verified compatible IDs enter this store; never credentials. */
export interface AccountView {
  readonly id: string;
  /** Position in the FULL native credential order, not the compatible pool. */
  readonly index: number;
  readonly label?: string;
}

/** Plugin-owned admission failure, NOT a native provider/authentication error. */
export class NoEnabledAccountsError extends Error {
  readonly wireReason: string;
  constructor(reason: "all-disabled" | "no-saved" | "no-compatible" = "no-compatible") {
    const issuer = "[opencode-openai-session-router]";
    const remedy = "/oai-router-accounts";
    super(reason === "all-disabled"
      ? `${issuer} All OpenAI accounts are disabled for routing. Enable an account with ${remedy}.`
      : reason === "no-saved"
        ? `${issuer} No saved OpenAI accounts are available for routing. Connect an OpenAI account, then review routing with ${remedy}.`
        : `${issuer} No enabled compatible OpenAI account is available for this routing operation. Enable a compatible account with ${remedy}.`);
    this.name = "NoEnabledAccountsError";
    // WebSocket close reasons have an actual 123-byte transport limit.
    this.wireReason = reason === "all-disabled"
      ? `${issuer} All OpenAI accounts are disabled. Enable one with ${remedy}.`
      : reason === "no-saved"
        ? `${issuer} No saved OpenAI accounts. Review ${remedy}.`
        : `${issuer} No enabled compatible account for this operation. Use ${remedy}.`;
  }
}

export interface LogicalCall {
  readonly handle: string;
  readonly sessionID: string;
  readonly kind: "primary" | "compaction" | "title" | "generate";
  readonly model?: ModelRef;
  routing: RoutingRequest;
  tried: Set<string>;
  limited: Set<string>;
  inFlight: number;
  outcome: "new" | "success" | "failure";
  recency: number;
  cancelled?: boolean;
  sentWebSocket?: boolean;
  readonly aborts: Set<AbortController>;
  /** Retained until explicit host lifecycle cleanup, including native re-entry. */
  exhaustion?: { readonly error: unknown };
}

export interface RoutingOperation {
  readonly call: LogicalCall;
  readonly routing: RoutingRequest;
  readonly tried: Set<string>;
  readonly limited: Set<string>;
  readonly retainedError?: unknown;
  terminalError?: unknown;
  succeeded: boolean;
}

/**
 * Only executing entries are protected. Eviction never recreates an operation:
 * an evicted handle fails locally before provider traffic. Success is retained
 * for native compaction's same-prepared-request nudge; that nudge is a NEW bounded
 * operation, starting at the current sticky assignment and CAS revision.
 */
export class RouterRuntime {
  readonly router = new SessionRouter([]);
  private accounts: readonly AccountView[] = [];
  private nativeOrder: readonly AccountView[] = [];
  private readonly calls = new Map<string, LogicalCall>();
  private readonly primary = new Map<string, boolean>();
  private readonly listeners = new Set<(snapshot: RouterSnapshot) => void>();
  private readonly durableListeners = new Set<(state: DurableRouting) => void>();
  private readonly accountsListeners = new Set<(snapshot: AccountsSnapshot) => void>();
  private disabledAccounts = new Set<string>();
  private durableText = "";
  private current: RouterSnapshot = { instanceID: crypto.randomUUID(), revision: 0, enabled: true, assignments: [] };
  private enabledValue = true;
  private currentAccounts: AccountsSnapshot = { instanceID: this.current.instanceID, revision: 0, accounts: [] };
  private disposed = false;
  private sequence = 0;
  readonly retryControl = new RetryControl(this.current.instanceID);

  constructor(private readonly capacity = 2048) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Invalid call capacity.");
  }

  get enabled(): boolean { return this.enabledValue; }
  get allAccountsDisabled(): boolean {
    return this.nativeOrder.length > 0 && this.nativeOrder.every(({ id }) => !this.accountEnabled(id));
  }

  /** Admission policy only: never cancel calls, reset the cursor or erase history. */
  setEnabled(enabled: boolean): RouterSnapshot {
    this.assertOpen();
    this.enabledValue = enabled;
    this.publish();
    return this.snapshot();
  }

  /** Preferences are keyed by stable native identity, never by menu position. */
  restoreAccountPreferences(disabled: readonly string[]): void {
    this.assertOpen();
    if (this.nativeOrder.length || this.calls.size) throw new Error("Account preferences must hydrate before admission.");
    this.disabledAccounts = new Set(disabled);
  }

  accountPreferences(): readonly string[] { return [...this.disabledAccounts].sort(); }
  accountEnabled(id: string): boolean { return !this.disabledAccounts.has(id); }

  setAccountEnabled(id: string, enabled: boolean): AccountsSnapshot {
    this.assertOpen();
    if (!this.nativeOrder.some((account) => account.id === id)) throw new Error("Native account no longer available.");
    if (enabled) this.disabledAccounts.delete(id); else this.disabledAccounts.add(id);
    this.updateCandidates();
    this.publish();
    return this.accountsSnapshot();
  }

  accountsSnapshot(): AccountsSnapshot { return structuredClone(this.currentAccounts); }

  subscribeAccounts(listener: (snapshot: AccountsSnapshot) => void): () => void {
    this.assertOpen();
    this.accountsListeners.add(listener);
    return () => { this.accountsListeners.delete(listener); };
  }

  private updateCandidates(): void {
    this.router.setAccounts(this.accounts.filter(({ id }) => this.accountEnabled(id)).map(({ id }) => id));
  }

  requireAvailable(candidates: readonly string[] = this.accounts.map(({ id }) => id)): void {
    if (!candidates.some((id) => this.available(id))) {
      throw new NoEnabledAccountsError(!this.nativeOrder.length ? "no-saved" :
        this.allAccountsDisabled ? "all-disabled" : "no-compatible");
    }
  }

  setAccounts(accounts: readonly AccountView[], nativeOrder: readonly AccountView[] = accounts): void {
    this.assertOpen();
    this.validateOrder(nativeOrder);
    this.validateOrder(accounts);
    if (accounts.some(({ id }) => !nativeOrder.some((account) => account.id === id))) {
      throw new Error("Eligible accounts must belong to the native credential order.");
    }
    this.accounts = accounts.map((account) => ({ ...account }));
    this.updateCandidates();
    this.nativeOrder = nativeOrder.map((account) => ({ ...account }));
    this.publish();
  }

  private validateOrder(accounts: readonly AccountView[]): void {
    if (accounts.some(({ index }) => !Number.isInteger(index) || index < 0) ||
        new Set(accounts.map(({ index }) => index)).size !== accounts.length ||
        accounts.some(({ id }) => !id) || new Set(accounts.map(({ id }) => id)).size !== accounts.length) {
      throw new Error("Native account indices must be distinct nonnegative integers.");
    }
  }

  /** Metadata-only display refresh; never resolve OAuth just to show history. */
  setNativeOrder(nativeOrder: readonly AccountView[]): void {
    this.assertOpen();
    this.validateOrder(nativeOrder);
    this.nativeOrder = nativeOrder.map((account) => ({ ...account }));
    this.accounts = this.accounts.filter(({ id }) => nativeOrder.some((account) => account.id === id));
    this.updateCandidates();
    this.publish();
  }

  restore(state: DurableRouting): void {
    this.assertOpen();
    if (this.calls.size || this.primary.size) throw new Error("Routing restore requires an unused runtime.");
    this.router.restore({
      assignments: state.sessions.flatMap((row) => row.accountID === null ? [] : [[row.sessionID, row.accountID] as const]),
      cursor: state.cursor,
    });
    for (const row of state.sessions) if (row.primary !== null) this.primary.set(row.sessionID, row.primary);
    this.publish();
  }

  durableSnapshot(): DurableRouting {
    const routing = this.router.state();
    return {
      version: 1,
      sessions: [...new Set([...this.primary.keys(), ...routing.assignments.map(([id]) => id)])].sort().map((sessionID) => ({
        sessionID,
        accountID: this.router.getAssignedAccount(sessionID) ?? null,
        primary: this.primary.get(sessionID) ?? null,
      })),
      cursor: routing.cursor,
    };
  }

  subscribeDurable(listener: (state: DurableRouting) => void): () => void {
    this.assertOpen();
    this.durableListeners.add(listener);
    return () => { this.durableListeners.delete(listener); };
  }

  /** Auxiliary requests do not change which account the primary UI displays. */
  setPrimaryProvider(sessionID: string, nativeOpenAI: boolean): void {
    this.assertOpen();
    this.primary.set(sessionID, nativeOpenAI);
    this.publish();
  }

  begin(sessionID: string, kind: LogicalCall["kind"], model?: ModelRef): LogicalCall {
    this.assertOpen();
    this.requireAvailable();
    if (this.calls.size >= this.capacity) {
      const idle = [...this.calls.values()].filter((call) => call.inFlight === 0).sort((a, b) =>
        Number(a.outcome !== "success") - Number(b.outcome !== "success") || a.recency - b.recency);
      if (!idle[0]) throw new Error("Routing call capacity reached: all entries are executing.");
      this.calls.delete(idle[0].handle);
    }
    const call: LogicalCall = {
      handle: crypto.randomUUID(),
      sessionID,
      kind,
      model: model && { providerID: model.providerID, id: model.id, variant: model.variant },
      routing: this.router.begin(sessionID),
      tried: new Set(),
      limited: new Set(),
      inFlight: 0,
      outcome: "new",
      recency: ++this.sequence,
      aborts: new Set(),
    };
    this.calls.set(call.handle, call);
    this.publish();
    return call;
  }

  lookup(handle: string): LogicalCall | undefined {
    const call = this.calls.get(handle);
    if (call) call.recency = ++this.sequence;
    return call;
  }

  contains(call: LogicalCall): boolean { return this.calls.get(call.handle) === call; }

  enter(call: LogicalCall): RoutingOperation {
    this.assertOpen();
    if (this.calls.get(call.handle) !== call) throw new Error("Routing state expired.");
    if (call.cancelled) throw new Error("Routing request cancelled.");
    if (call.inFlight) throw new Error("Routing exchange already executing.");
    // Native nonrate retry is still the SAME operation: do not forget accounts
    // already rejected by a rate limit. Only a successful auxiliary/nudge starts
    // a fresh bounded operation/current sticky CAS revision.
    const fresh = !call.exhaustion && (call.outcome === "new" || call.outcome === "success");
    if (fresh) this.requireAvailable();
    const routing = fresh ? this.router.begin(call.sessionID) : call.routing;
    const tried = fresh ? new Set<string>() : call.tried;
    const limited = fresh ? new Set<string>() : call.limited;
    call.routing = routing;
    call.tried = tried;
    call.limited = limited;
    if (fresh) call.sentWebSocket = false;
    call.inFlight++;
    call.recency = ++this.sequence;
    return { call, routing, tried, limited, retainedError: call.exhaustion?.error, succeeded: false };
  }

  complete(operation: RoutingOperation, accountID: string): void {
    const { call } = operation;
    if (this.disposed || call.cancelled || this.calls.get(call.handle) !== call) return;
    operation.succeeded = true;
    call.exhaustion = undefined;
    // Already-sent output may finish after a toggle. Recognize success but never
    // newly commit an account that is now disabled/removed/incompatible.
    if (!this.available(accountID)) return;
    this.router.commit(operation.routing, accountID);
    this.publish();
  }

  retain(operation: RoutingOperation, error: unknown): void {
    operation.terminalError = error;
    if (this.calls.get(operation.call.handle) === operation.call) operation.call.exhaustion = { error };
  }

  end(operation: RoutingOperation): void {
    const { call } = operation;
    call.inFlight--;
    call.outcome = operation.succeeded ? "success" : "failure";
    call.recency = ++this.sequence;
  }

  available(accountID: string): boolean {
    return this.accountEnabled(accountID) && this.accounts.some(({ id }) => id === accountID);
  }

  commit(call: LogicalCall, accountID: string): boolean {
    if (this.disposed || this.calls.get(call.handle) !== call || call.exhaustion || !this.available(accountID)) return false;
    const accepted = this.router.commit(call.routing, accountID);
    this.publish();
    return accepted;
  }

  release(handle: string): void {
    if (this.calls.get(handle)?.inFlight === 0) this.calls.delete(handle);
  }

  releaseSessionCalls(sessionID: string, primaryOnly = false): void {
    for (const [handle, call] of this.calls) {
      if (call.sessionID === sessionID && call.inFlight === 0 &&
          (!primaryOnly || call.kind === "primary")) this.calls.delete(handle);
    }
  }

  removeSession(sessionID: string): void {
    this.router.removeSession(sessionID);
    this.primary.delete(sessionID);
    for (const [handle, call] of this.calls) {
      if (call.sessionID === sessionID) {
        this.cancel(call);
        this.calls.delete(handle);
      }
    }
    this.publish();
  }

  snapshot(): RouterSnapshot {
    return structuredClone(this.current);
  }

  subscribe(listener: (snapshot: RouterSnapshot) => void): () => void {
    this.assertOpen();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Stop admission/completions without destroying values still being saved. */
  stop(): void {
    this.disposed = true;
    for (const call of this.calls.values()) this.cancel(call);
  }

  dispose(): void {
    this.stop();
    this.retryControl.dispose();
    this.calls.clear();
    this.listeners.clear();
    this.durableListeners.clear();
    this.accountsListeners.clear();
    for (const [id] of this.router.entries()) this.router.removeSession(id);
    this.primary.clear();
    this.accounts = [];
    this.nativeOrder = [];
  }

  cancel(call: LogicalCall): void {
    call.cancelled = true;
    for (const abort of call.aborts) abort.abort();
  }

  cancelPrimary(sessionID: string): void {
    for (const call of this.calls.values()) {
      if (call.sessionID === sessionID && call.kind === "primary") this.cancel(call);
    }
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error("Routing runtime is disposed.");
  }

  private publish(): void {
    const accounts = this.nativeOrder.map(({ id, index, label }) => ({
      id, index, label: label ?? id, enabled: this.accountEnabled(id),
    }));
    if (JSON.stringify(accounts) !== JSON.stringify(this.currentAccounts.accounts)) {
      this.currentAccounts = { instanceID: this.current.instanceID, revision: this.currentAccounts.revision + 1, accounts };
      for (const listener of this.accountsListeners) listener(this.accountsSnapshot());
    }
    const durable = this.durableSnapshot();
    const text = JSON.stringify(durable);
    if (text !== this.durableText) {
      this.durableText = text;
      for (const listener of this.durableListeners) listener(durable);
    }
    const assignments = [...new Set([
      ...this.primary.keys(),
      ...this.router.entries().map(([id]) => id),
    ])].sort().map((sessionID) => ({
      sessionID,
      accountIndex: this.primary.get(sessionID) === true
        ? this.nativeOrder.find(({ id }) => id === this.router.getAssignedAccount(sessionID))?.index ?? null
        : null,
    }));
    if (this.current.enabled === this.enabledValue &&
        JSON.stringify(assignments) === JSON.stringify(this.current.assignments)) return;
    this.current = { instanceID: this.current.instanceID, revision: this.current.revision + 1,
      enabled: this.enabledValue, assignments };
    for (const listener of this.listeners) listener(this.snapshot());
  }
}
