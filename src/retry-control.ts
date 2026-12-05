import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}
export interface ManagedFailure {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly kind: "primary" | "compaction" | "generate" | "title";
  readonly handle: string;
}
export interface RetryContext {
  readonly sessionID: string;
  readonly model: ModelRef;
  readonly error: { readonly response?: { readonly body: string } };
}
export const CONTROL = "_opencode_local_router";
export const ORIGINAL = "_opencode_local_original";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const record = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * LOCAL wire diagnostics, inserted only on confirmed native limit termination
 * (HTTP/wire429 or the exact WS-only affirmative code admission predicate).
 * HOST's bundled provider constructs/parses its own errors. No SDK AIError
 * instance or model implementation crosses the host module-identity boundary.
 */
export class RetryControl {
  #key = randomBytes(32);
  #closed = false;
  constructor(private readonly runtimeID: string) {}
  private mac(value: string): Buffer {
    return createHmac("sha256", this.#key).update(value).digest();
  }

  seal(original: string, failure: ManagedFailure, requestURL: string): string {
    if (this.#closed) throw new Error("Routing runtime closed.");
    let wire: unknown;
    try { wire = JSON.parse(original); } catch {}
    if (!record(wire)) {
      const text = original.trim();
      const fallback = "Provider request failed with HTTP 429";
      const url = new URL(requestURL);
      const message = !text || /^<(?:!doctype|html)/i.test(text)
        ? `${fallback} (POST ${url.origin}${url.pathname})`
        : `${fallback}: ${text.length > 2000 ? text.slice(0, 2000) + "…" : text}`;
      // Known accepted limitation: escaping non-JSON text (especially a newline
      // after native message truncation) can change native quota classification.
      wire = { message, [ORIGINAL]: original };
    } else if (CONTROL in wire || ORIGINAL in wire) {
      throw new Error("Reserved local diagnostic field collision.");
    }
    const context: ManagedFailure = {
      sessionID: failure.sessionID,
      model: { providerID: failure.model.providerID, id: failure.model.id, variant: failure.model.variant },
      kind: failure.kind, handle: failure.handle,
    };
    const claims = {
      version: 1, runtimeID: this.runtimeID, ...context, finalNativeLimit: true,
      original: Buffer.from(original, "utf16le").toString("base64"),
      digest: digest(JSON.stringify(wire)),
    };
    const value = Buffer.from(JSON.stringify(claims)).toString("hex");
    if (!record(wire)) throw new Error("Invalid native diagnostic.");
    return JSON.stringify({ ...wire, [CONTROL]: `${value}.${this.mac(value).toString("hex")}` });
  }

  verify(context: RetryContext): { originalBody: string; failure: ManagedFailure } | undefined {
    if (this.#closed) return;
    try {
      const wire: unknown = JSON.parse(context.error.response?.body ?? "");
      if (!record(wire) || typeof wire[CONTROL] !== "string") return;
      const match = /^([0-9a-f]+)\.([0-9a-f]{64})$/.exec(wire[CONTROL]);
      if (!match || match[1]!.length % 2) return;
      const value = match[1]!;
      if (!timingSafeEqual(Buffer.from(match[2]!, "hex"), this.mac(value))) return;
      const claims = JSON.parse(Buffer.from(value, "hex").toString());
      if (claims.version !== 1 || claims.runtimeID !== this.runtimeID || claims.finalNativeLimit !== true ||
          !["primary", "compaction"].includes(claims.kind) || typeof claims.handle !== "string" ||
          claims.sessionID !== context.sessionID || claims.model?.providerID !== context.model.providerID ||
          claims.model.id !== context.model.id || claims.model.variant !== context.model.variant ||
          typeof claims.original !== "string") return;
      delete wire[CONTROL];
      if (digest(JSON.stringify(wire)) !== claims.digest) return;
      return { originalBody: Buffer.from(claims.original, "base64").toString("utf16le"), failure: claims };
    } catch { return; }
  }
  dispose(): void { this.#closed = true; this.#key.fill(0); }
}
