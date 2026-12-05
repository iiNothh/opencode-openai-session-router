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

/** Public payloads deliberately contain no native connection IDs or labels. */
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
  },
  events: { changed: { schema: snapshot } },
});
