/** Public, non-secret UI state. Account indices follow native OpenAI list order. */
export interface SessionAccountView {
  readonly sessionID: string;
  /** The sticky assignment, not an unconfirmed failover candidate. */
  readonly accountIndex: number | null;
}

export interface RouterSnapshot {
  /** OFF delegates new requests to native OpenCode; assignments remain history. */
  readonly enabled: boolean;
  /** Distinguishes runtime reloads, whose revision counters restart at zero. */
  readonly instanceID: string;
  readonly revision: number;
  readonly assignments: readonly SessionAccountView[];
}

/** Saved native identities and menu positions only; never OAuth credentials. */
export interface AccountRoutingView {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly enabled: boolean;
}

export interface AccountsSnapshot {
  readonly instanceID: string;
  readonly revision: number;
  readonly accounts: readonly AccountRoutingView[];
}
