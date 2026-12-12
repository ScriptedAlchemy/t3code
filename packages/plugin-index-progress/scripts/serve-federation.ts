#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import { acquireIndexArtifacts } from "./artifacts.ts";

const serve = Effect.fn("IndexProgress.serve")(function* ({ port }: { readonly port: number }) {
  const artifact = yield* acquireIndexArtifacts(port);
  yield* Console.log(`Index progress Node artifact: ${artifact.entry}`);
  return yield* Effect.never;
}, Effect.scoped);
const command = Command.make(
  "serve-index-federation",
  {
    port: Argument.Int("port").pipe(
      Argument.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
      Argument.withDefault(3107),
    ),
  },
  serve,
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
