import { Rpc } from "@opencode/schema/rpc";
import { Schema } from "effect";

const snapshot = Schema.toStandardSchemaV1(Schema.Struct({
  enabled: Schema.Boolean,
  instanceID: Schema.String,
  revision: Schema.Number,
  assignments: Schema.Array(Schema.Struct({
    sessionID: Schema.String,
    accountIndex: Schema.NullOr(Schema.Number),
  })),
}));

const accountsSnapshot = Schema.toStandardSchemaV1(Schema.Struct({
  instanceID: Schema.String,
  revision: Schema.Number,
  accounts: Schema.Array(Schema.Struct({
    id: Schema.String,
    index: Schema.Number,
    label: Schema.String,
    enabled: Schema.Boolean,
  })),
}));

/** Public payloads contain no tokens, private capabilities or signing keys. */
export const RouterRpc = Rpc.define({
  id: "opencode-openai-session-router",
  methods: {
    snapshot: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: snapshot,
    },
    setEnabled: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ enabled: Schema.Boolean })),
      output: snapshot,
    },
    accounts: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: accountsSnapshot,
    },
    setAccountEnabled: {
      input: Schema.toStandardSchemaV1(Schema.Struct({
        id: Schema.String,
        enabled: Schema.Boolean,
      })),
      output: accountsSnapshot,
    },
  },
  events: {
    changed: { schema: snapshot },
    accountsChanged: { schema: accountsSnapshot },
  },
});
