/** API-independent routing core for opencode-openai-session-router. */
export class NoAccountsError extends Error {
  constructor() {
    super("No accounts are available.");
    this.name = "NoAccountsError";
  }
}

export interface RoutingRequest {
  readonly sessionId: string;
  readonly revision: number;
  readonly candidates: readonly string[];
}
export interface RoutingState {
  readonly assignments: readonly (readonly [string, string])[];
  readonly cursor: { readonly nextAccountID: string | null; readonly order: readonly string[] };
}

export class SessionRouter {
  private accounts: string[] = [];
  private nextAccountId: string | undefined;
  private cursorOrder: string[] = [];
  private readonly assignments = new Map<string, string>();
  private readonly revisions = new Map<string, number>();
  private revision = 0;

  constructor(accountIds: readonly string[]) {
    this.setAccounts(accountIds);
  }

  /**
   * Account IDs must be stable identities, not positions in an external list.
   * Retain the next round-robin account if possible; otherwise use its next
   * surviving successor in the old order, or the first new account.
    * Historical assignments survive pool changes; unavailable accounts allocate
    * again only on the next request, never merely on metadata refresh.
   */
  setAccounts(accountIds: readonly string[]): void {
    if (accountIds.some((id) => !id) || new Set(accountIds).size !== accountIds.length) {
      throw new Error("Account IDs must be nonempty and unique.");
    }

    const available = new Set(accountIds);
    if (!accountIds.length) {
      this.accounts = [];
      return;
    }
    const nextIndex = this.cursorOrder.indexOf(this.nextAccountId ?? "");
    let next: string | undefined;
    for (let offset = 0; nextIndex >= 0 && offset < this.cursorOrder.length; offset++) {
      const id = this.cursorOrder[(nextIndex + offset) % this.cursorOrder.length]!;
      if (available.has(id)) {
        next = id;
        break;
      }
    }
    this.accounts = [...accountIds];
    this.nextAccountId = next ?? this.accounts[0];
    this.cursorOrder = [...accountIds];
  }

  state(): RoutingState {
    return { assignments: this.entries(), cursor: { nextAccountID: this.nextAccountId ?? null, order: [...this.cursorOrder] } };
  }

  /** Startup only: no calls/capabilities or CAS revisions survive a generation. */
  restore(state: RoutingState): void {
    if (this.assignments.size || this.accounts.length) throw new Error("Routing restore requires an unused router.");
    for (const [sessionID, accountID] of state.assignments) {
      this.assignments.set(sessionID, accountID);
      this.revisions.set(sessionID, ++this.revision);
    }
    this.nextAccountId = state.cursor.nextAccountID ?? undefined;
    this.cursorOrder = [...state.cursor.order];
  }

  getAssignedAccount(sessionId: string): string | undefined {
    return this.assignments.get(sessionId);
  }

  entries(): readonly (readonly [string, string])[] {
    return [...this.assignments];
  }

  removeSession(sessionId: string): void {
    this.assignments.delete(sessionId);
    this.revisions.delete(sessionId);
  }

  begin(sessionId: string): RoutingRequest {
    const candidates = this.getCandidates(sessionId);
    return { sessionId, candidates, revision: this.revisions.get(sessionId)! };
  }

  /** An accepted completion invalidates every older overlapping request. */
  commit(request: RoutingRequest, accountId: string): boolean {
    if (
      this.revisions.get(request.sessionId) !== request.revision ||
      !request.candidates.includes(accountId) ||
      !this.accounts.includes(accountId)
    ) return false;
    this.assignments.set(request.sessionId, accountId);
    this.revisions.set(request.sessionId, ++this.revision);
    return true;
  }

  /** A fresh logical request gets a fresh, bounded candidate snapshot. */
  getCandidates(sessionId: string): readonly string[] {
    if (this.accounts.length === 0) throw new NoAccountsError();

    let assigned = this.assignments.get(sessionId);
    if (assigned === undefined || !this.accounts.includes(assigned)) {
      assigned = this.nextAccountId!;
      this.assignments.set(sessionId, assigned);
      this.revisions.set(sessionId, ++this.revision);
      const index = this.accounts.indexOf(assigned);
      this.nextAccountId = this.accounts[(index + 1) % this.accounts.length];
    }
    const start = this.accounts.indexOf(assigned);
    return [...this.accounts.slice(start), ...this.accounts.slice(0, start)];
  }

  /**
   * The adapter classifies rate-limit errors (e.g. HTTP 429); all other errors
   * stop immediately. Exhaustion throws the last rate-limit error unchanged.
   * No clocks, cooldowns, or cross-request failure state are maintained.
   *
   * Changes during an attempt: new accounts wait until the next request;
   * removed accounts are skipped and cannot become assigned on success.
   * Concurrent requests are independent; stale completions cannot overwrite
   * an assignment accepted since their request began.
   */
  async run<T>(
    sessionId: string,
    attempt: (accountId: string) => T | Promise<T>,
    isRateLimit: (error: unknown) => boolean,
  ): Promise<T> {
    const request = this.begin(sessionId);
    const candidates = request.candidates;
    let lastError: unknown = new NoAccountsError();
    for (const accountId of candidates) {
      if (!this.accounts.includes(accountId)) continue;
      let result: T;
      try {
        result = await attempt(accountId);
      } catch (error) {
        if (!isRateLimit(error)) throw error;
        lastError = error;
        continue;
      }
      this.commit(request, accountId);
      return result;
    }
    throw lastError;
  }
}
