import { protocol, route } from "@opencode/ai/protocols/openai-responses";
import { Effect, Schema } from "effect";
import { ai, type LLMRequest } from "@opencode/ai/effect";
import { HttpClientResponse } from "effect/http";
import { CONTROL, ORIGINAL, record } from "./retry-control";

// Public published native codec, not a replacement model or private core import.
// Decoding failures remain relay-local: host receives original wire/connection
// failure and constructs its own bundled errors.
const decode = Schema.decodeUnknownSync(protocol.stream.event);
type NativeEvent = ReturnType<typeof decode>;
export function wireEvent(raw: string): NativeEvent {
  const original: unknown = JSON.parse(raw);
  if (record(original) && (CONTROL in original || ORIGINAL in original)) {
    throw new Error("Reserved local diagnostic field collision.");
  }
  const event = decode(raw);
  if (!record(event)) throw new Error("Invalid native event.");
  if (CONTROL in event || ORIGINAL in event) throw new Error("Reserved local diagnostic field collision.");
  return event;
}
export const terminal = (event: Record<string, any>) =>
  ["error", "response.failed", "response.incomplete", "response.completed"].includes(event.type);
/** Admission uses ONLY numeric wire status429, never wording/code-derived guesses. */
export function wire429(event: Record<string, any>): boolean {
  return ["error", "response.failed"].includes(event.type) &&
    !(typeof event.status === "number" && typeof event.status_code === "number" && event.status !== event.status_code) &&
    (event.status === 429 || event.status_code === 429);
}
const nativeLimitCodes = new Set([
  "rate_limit_exceeded", "rate_limit_error", "too_many_requests", "insufficient_quota",
]);
/**
 * WS may omit numeric status. Use ONLY these exact affirmative native codes at
 * published errorDetail precedence. No wording, substring or HTTP400 admission.
 * Official Responses schemas permit absent status; actual Codex incidence is
 * unverified. Conflicting/malformed evidence closes the exchange, not guesses.
 */
export function wsLimit(event: Record<string, any>): boolean {
  if (!["error", "response.failed"].includes(event.type)) return false;
  const statuses = [event.status, event.status_code].filter((status) => status !== undefined);
  if (statuses.some((status) => typeof status !== "number" || !Number.isInteger(status)) ||
      (statuses.length === 2 && statuses[0] !== statuses[1])) throw new Error("Conflicting or malformed native status.");
  if (statuses.length) return statuses[0] === 429;
  const nested = event.error ?? event.response?.error;
  if ((event.code !== undefined && typeof event.code !== "string") ||
      (nested !== undefined && nested !== null && !record(nested) && typeof nested !== "string") ||
      (record(nested) && nested.code !== undefined && typeof nested.code !== "string")) {
    throw new Error("Malformed native error code.");
  }
  const code = event.code ?? (record(nested) ? nested.code : undefined);
  return typeof code === "string" && nativeLimitCodes.has(code);
}

/** Conservative native lifecycle observer. Host still performs authoritative parsing. */
export class ResponseLifecycle {
  private id?: string;
  private ended = false;
  private invalid = false;
  visible = false;
  success = false;
  // Validation ONLY, never returned to HOST or used to execute tools/a model.
  // Native fallback parsing supports undeclared custom tools. We discard parsed
  // tool values (which may differ from HOST's schema-aware values); focused wire
  // regressions cover ordinary/custom/@options/hosted/reasoning lifecycles.
  private parser = protocol.stream.initial({
    model: { id: "relay-validation", provider: "openai", route: {
      id: "openai.responses", providerMetadataKey: "openai",
    } }, messages: [], tools: [],
  } as unknown as LLMRequest);

  observe(event: NativeEvent): void {
    if (this.ended) { this.invalid = true; this.success = false; throw new Error("Native event after terminal."); }
    if (event.type === "response.created") {
      if (this.id || typeof event.response?.id !== "string" || !event.response.id) this.invalid = true;
      else this.id = event.response.id;
    } else if (event.type.startsWith("response.") && !this.id) this.invalid = true;
    if (event.response?.id && event.response.id !== this.id) this.invalid = true;
    if (!["error", "response.failed", "response.incomplete"].includes(event.type) && !this.invalid) {
      try {
        const [next, output] = Effect.runSync(protocol.stream.step(this.parser, event));
        this.parser = next;
        if (output.some((item) => item.type === "tool-input-error")) this.invalid = true;
      } catch { this.invalid = true; }
    }
    // Buffer ONLY safe response setup/keepalive. Any unknown response extension,
    // item (including hosted tools), reasoning, or action is treated as observable.
    if (!["response.created", "response.in_progress", "ping", "keepalive"].includes(event.type) &&
        !terminal(event)) this.visible = true;
    if (terminal(event)) {
      this.ended = true;
      this.success = !this.invalid && !!this.id && event.type === "response.completed" &&
        event.response?.id === this.id && event.response?.status === "completed" &&
        Array.isArray(event.response.output);
    }
  }
}

// The endpoint response codec is not exported independently. Reuse the PUBLIC
// endpoint operation with one fixed in-memory executor: its whole-response codec,
// checkpoint requirement and conversion run unchanged. No network executor/service
// is supplied; this local model/request/error is NEVER returned to HOST.
const compactRequest = ai.request({ model: route.model({ id: "relay-validation" }), prompt: "Local response validation only." });
export async function compactSuccess(raw: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const value = JSON.parse(raw);
    if (!record(value) || CONTROL in value || ORIGINAL in value) return false;
    await Effect.runPromise(Effect.scoped(route.compact!.endpoint!(compactRequest, {
      execute: (request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(raw, {
        status: 200, headers: { "content-type": "application/json" },
      }))),
    })), { signal });
    return true;
  } catch { return false; }
}
export const sseFrame = (raw: string): string => raw.split("\n").map((line) => `data: ${line}`).join("\n") + "\n\n";

/** SSE framing only; protocol payloads use the native codec. UTF8/chunk-safe. */
export async function* sseData(
  body: ReadableStream<Uint8Array>, signal: AbortSignal, maxFrame = 8 * 1024 * 1024,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pendingCR = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw new Error("Relay request cancelled.");
      const next = await reader.read();
      let text = decoder.decode(next.value, { stream: !next.done });
      if (pendingCR) text = "\r" + text;
      pendingCR = !next.done && text.endsWith("\r");
      if (pendingCR) text = text.slice(0, -1);
      buffer += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        if (frame.length > maxFrame) throw new Error("Native SSE frame too large.");
        buffer = buffer.slice(end + 2);
        const data = frame.split("\n").filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (data && data !== "[DONE]") yield data;
      }
      if (buffer.length > maxFrame) throw new Error("Native SSE frame too large.");
      if (next.done) {
        if (buffer.trim()) throw new Error("Truncated native SSE frame.");
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
