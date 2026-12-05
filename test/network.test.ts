import { expect, test } from "bun:test";
import { webSocketProxy } from "../src/network";

test("native WS env ordering, case/empty semantics and loopback bypass are pure (no environment mutation)", () => {
  const environment = {
    WSS_PROXY: "http://wss-proxy.invalid", HTTPS_PROXY: "http://https-proxy.invalid",
    WS_PROXY: "http://ws-proxy.invalid", HTTP_PROXY: "http://http-proxy.invalid", ALL_PROXY: "http://all-proxy.invalid",
  };
  expect(webSocketProxy("wss://chatgpt.com/backend-api/codex/responses", environment)).toBe(environment.WSS_PROXY);
  expect(webSocketProxy("ws://example.invalid/responses", environment)).toBe(environment.WS_PROXY);
  expect(webSocketProxy("wss://example.invalid", { HTTPS_PROXY: "secure", ALL_PROXY: "all" })).toBe("secure");
  expect(webSocketProxy("ws://example.invalid", { HTTP_PROXY: "plain", ALL_PROXY: "all" })).toBe("plain");
  expect(webSocketProxy("wss://example.invalid", { wss_proxy: "lower", HTTPS_PROXY: "secure" })).toBe("lower");
  expect(webSocketProxy("wss://example.invalid", { WSS_PROXY: "", wss_proxy: "lower", HTTPS_PROXY: "secure" })).toBe("");
  expect(webSocketProxy("ws://example.invalid", { all_proxy: "all" })).toBe("all");
  expect(webSocketProxy("ws://127.0.0.1:23456/op", environment)).toBeUndefined();
  expect(webSocketProxy("ws://localhost:23456/op", environment)).toBeUndefined();
  expect(environment.WSS_PROXY).toBe("http://wss-proxy.invalid");
});

test("native NO_PROXY exact/domain/wildcard/port rules", () => {
  for (const noProxy of ["chatgpt.com", "chatgpt.com:443", "*", ".chatgpt.com", "*.chatgpt.com", "other.invalid, chatgpt.com"]) {
    const hostname = noProxy.startsWith(".") || noProxy.startsWith("*.") ? "sub.chatgpt.com" : "chatgpt.com";
    expect(webSocketProxy(`wss://${hostname}/responses`, { NO_PROXY: noProxy, ALL_PROXY: "proxy" })).toBeUndefined();
  }
  expect(webSocketProxy("wss://chatgpt.com", { NO_PROXY: "chatgpt.com:80", ALL_PROXY: "proxy" })).toBe("proxy");
  expect(webSocketProxy("wss://chatgpt.com", { NO_PROXY: ".chatgpt.com", ALL_PROXY: "proxy" })).toBe("proxy");
  expect(webSocketProxy("wss://chatgpt.com", { no_proxy: "*", ALL_PROXY: "proxy" })).toBeUndefined();
  expect(webSocketProxy("wss://chatgpt.com", { NO_PROXY: "", no_proxy: "*", ALL_PROXY: "proxy" })).toBe("proxy");
});
