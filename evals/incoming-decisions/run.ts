#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { makeIncomingDecisionShadow } from "./IncomingDecisionShadow.ts";

const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class EvaluationError extends Schema.TaggedError<EvaluationError>()("EvaluationError", {
  message: Schema.String,
}) {}

const command = Command.make(
  "incoming-decisions",
  { input: Flag.String("input") },
  Effect.fn("incomingDecisions.run")(function* ({ input }) {
    const fs = yield* FileSystem.FileSystem;
    const result = decodeResult(yield* fs.readFileString(input));
    if (Option.isNone(result)) {
      return yield* new EvaluationError({ message: "Invalid JSON result." });
    }
    const shadow = yield* makeIncomingDecisionShadow(yield* Config.String("T3_INCOMING_DECISION"));
    const { receipt } = yield* shadow.observe(result.value);
    yield* Console.log(yield* encodeReceipt(receipt));
    if (receipt.status !== "decision") {
      return yield* new EvaluationError({ message: `No decision (${receipt.status}).` });
    }
  }),
);

Command.run(command, { version: "1" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
