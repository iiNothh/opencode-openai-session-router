import { expect, test } from "bun:test";
import { RouterRpc } from "../src/rpc";
import type { RouterSnapshot } from "../src/panel-contract";

test("public RPC has a typed empty input and matching full snapshot event", async () => {
  expect(RouterRpc.id).toBe("opencode-openai-session-router");
  const input = await RouterRpc.methods.snapshot.input["~standard"].validate({});
  expect(input).toEqual({ value: {} });
  const snapshot: RouterSnapshot = {
    instanceID: "test-runtime",
    revision: 3,
    enabled: true,
    assignments: [
      { sessionID: "parent", accountIndex: 12 },
      { sessionID: "nested-child", accountIndex: null },
    ],
  };
  expect(await RouterRpc.methods.snapshot.output["~standard"].validate(snapshot))
    .toEqual({ value: snapshot });
  expect(await RouterRpc.events.changed.schema["~standard"].validate(snapshot))
    .toEqual({ value: snapshot });
});

test("RPC rejects malformed payloads", async () => {
  const result = await RouterRpc.methods.snapshot.output["~standard"].validate({
    revision: "not-a-revision",
    assignments: [],
  });
  expect(result).toHaveProperty("issues");
  expect(await RouterRpc.methods.setEnabled.input["~standard"].validate({ enabled: false }))
    .toEqual({ value: { enabled: false } });
  for (const input of [{}, { enabled: "off" }, { enabled: 0 }]) {
    expect(await RouterRpc.methods.setEnabled.input["~standard"].validate(input)).toHaveProperty("issues");
  }
  expect(await RouterRpc.methods.setEnabled.output["~standard"].validate({
    instanceID: "runtime", revision: 4, enabled: false, assignments: [],
  })).toEqual({ value: { instanceID: "runtime", revision: 4, enabled: false, assignments: [] } });
  expect(await RouterRpc.methods.snapshot.output["~standard"].validate({
    instanceID: "runtime", revision: 4, assignments: [],
  })).toHaveProperty("issues");
});
