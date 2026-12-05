type Environment = Readonly<Record<string, string | undefined>>;
const value = (environment: Environment, name: string) => environment[name] ?? environment[name.toLowerCase()];
/**
 * Source-aligned with v2.4.4 core/effect/websocket-constructor/options.ts.
 * Public server-owned policy projection, no private import or global env edits.
 * This specifies intended selection, NOT a claim about Bun implicit proxy IO.
 */
export function webSocketProxy(input: string, environment: Environment = process.env): string | undefined {
  const url = new URL(input);
  if (["127.0.0.1", "localhost", "::1"].includes(url.hostname)) return;
  const noProxy = value(environment, "NO_PROXY");
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  const hostname = url.hostname.toLowerCase();
  if (noProxy?.split(/[\s,]+/).some((entry) => {
    if (!entry) return false;
    if (entry === "*") return true;
    const match = /^(.+?):(\d+)$/.exec(entry);
    if (match?.[2] && match[2] !== port) return false;
    const host = (match?.[1] ?? entry).toLowerCase().replace(/^\*/, "");
    return host.startsWith(".") ? hostname.endsWith(host) : hostname === host;
  })) return;
  return value(environment, url.protocol === "wss:" ? "WSS_PROXY" : "WS_PROXY") ??
    value(environment, url.protocol === "wss:" ? "HTTPS_PROXY" : "HTTP_PROXY") ??
    value(environment, "ALL_PROXY");
}
