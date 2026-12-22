import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { makeChecker } from "./checker.ts";
import { TlaReport, TlaSnapshot, WorkerInput } from "./model.ts";

const strict = { onExcessProperty: "error" } as const;
const decodeLaunch = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      project: Schema.Struct({ workspaceRoot: Schema.String }),
      cache: Schema.optionalKey(Schema.Struct({ directory: Schema.String })),
    }),
  ),
);
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      worktreePath: Schema.NullOr(Schema.String),
      repositoryRoot: Schema.optionalKey(Schema.String),
      input: WorkerInput,
    }),
  ),
  strict,
);

const encodeReply = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Int, value: Schema.NullOr(Schema.Union([TlaReport, TlaSnapshot])) }),
  ),
);

export const serve = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const checker = yield* makeChecker;
  let workspaceRoot: string | undefined;
  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect(
      Effect.fn("TlaWorker.line")(function* (line: string) {
        if (workspaceRoot === undefined) {
          const { project, cache } = yield* decodeLaunch(line);
          workspaceRoot = project.workspaceRoot;
          if (cache) yield* checker.restore(cache.directory);
          return [];
        }
        const { id, worktreePath, input } = yield* decodeRequest(line);
        const root = worktreePath ?? workspaceRoot;
        const value = input.action === "start" ? null : yield* checker[input.action](root);
        return [(yield* encodeReply({ id, value })) + "\n"];
      }),
    ),
    Stream.flatMap(Stream.fromIterable),
    Stream.run(stdio.stdout()),
  );
}).pipe(Effect.scoped);

if (import.meta.main) {
  serve.pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}
