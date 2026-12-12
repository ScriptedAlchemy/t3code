import {
  FeatureTaskContext,
  defineFeatureTask,
  implementFeatureDomainCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureResources, FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  IndexState,
  indexCancel,
  indexDomain,
  indexHelper,
  indexIdentity,
  indexRead,
  indexStart,
  indexTask,
} from "./metadata.ts";

const sources = [
  "export const alpha = 1; export function beta() {}",
  "interface Gamma {} export class Delta {} const epsilon = true;",
  "type Zeta = string; function eta() {}",
] as const;
const decodeState = Schema.decodeUnknownSync(IndexState);
const decodeStateEffect = Schema.decodeUnknownEffect(IndexState);
const HelperOutput = Schema.Struct({ symbols: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) });
const decodeHelperOutput = Schema.decodeUnknownEffect(HelperOutput);
const nextJob = (epoch: number, offset: number) => ({
  localId: indexTask.localId,
  version: indexTask.version,
  key: `index-${epoch}-${offset}`,
  serializationKey: "index",
  payload: { epoch, offset },
});
const progress = (state: IndexState) => ({ localId: "progress", version: 1, payload: state });

const domain: FeatureDomainImplementation = {
  declaration: indexDomain,
  state: IndexState,
  initialState: { epoch: 0, status: "idle", completed: 0, total: 0, symbols: 0 },
  commands: [
    implementFeatureDomainCommand(indexStart, ({ snapshot }) => {
      const previous = decodeState(snapshot.state);
      const state: IndexState = {
        epoch: previous.epoch + 1,
        status: "running",
        completed: 0,
        total: sources.length,
        symbols: 0,
      };
      return Result.succeed({
        state,
        events: [progress(state)],
        intents: [{ type: "work.cancel" }],
        jobs: [nextJob(state.epoch, 0)],
        result: { epoch: state.epoch },
      });
    }),
    implementFeatureDomainCommand(indexCancel, ({ snapshot }) => {
      const previous = decodeState(snapshot.state);
      const state: IndexState = {
        epoch: previous.epoch + 1,
        status: "cancelled",
        completed: previous.completed,
        total: previous.total,
        symbols: previous.symbols,
      };
      return Result.succeed({
        state,
        events: [progress(state)],
        intents: [{ type: "work.cancel" }],
        jobs: [],
        result: { epoch: state.epoch },
      });
    }),
  ],
  events: [{ localId: "progress", version: 1, payload: IndexState }],
  tasks: [
    defineFeatureTask({
      ...indexTask,
      payload: Schema.Struct({
        epoch: Schema.Int,
        offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: sources.length - 1 })),
      }),
      error: FeatureResourceError,
      run: Effect.fn("IndexProgress.indexChunk")(function* (input) {
        const context = yield* FeatureTaskContext;
        const resources = yield* FeatureResources;
        const previous = yield* decodeStateEffect(context.snapshot.state).pipe(Effect.orDie);
        if (
          previous.epoch !== input.epoch ||
          previous.status !== "running" ||
          previous.completed !== input.offset
        ) {
          return yield* new FeatureResourceError({ code: "stale" });
        }
        const helper = yield* resources
          .run(indexHelper.localId, { text: sources[input.offset]! })
          .pipe(
            Effect.flatMap((value) =>
              decodeHelperOutput(value).pipe(
                // oxlint-disable-next-line t3code/require-error-cause -- Plugin errors expose only the declared category, since the cause can contain host data.
                Effect.mapError(() => new FeatureResourceError({ code: "invalid-output" })),
              ),
            ),
            Effect.result,
          );
        if (Result.isFailure(helper)) {
          const state: IndexState = {
            ...previous,
            status: "failed",
            failureCode: helper.failure.code,
          };
          return { state, events: [progress(state)], intents: [], jobs: [], result: state };
        }
        const completed = input.offset + 1;
        const done = completed === sources.length;
        const state: IndexState = {
          ...previous,
          completed,
          symbols: previous.symbols + helper.success.symbols,
          status: done ? "completed" : "running",
        };
        return {
          state,
          events: [progress(state)],
          intents: done
            ? [
                {
                  type: "notice.publish" as const,
                  text: `Index complete: ${completed} files, ${state.symbols} symbols.`,
                },
              ]
            : [],
          jobs: done ? [] : [nextJob(input.epoch, completed)],
          result: state,
        };
      }),
    }),
  ],
};

export const featurePlugin = {
  ...indexIdentity,
  target: "node",
  domains: [domain],
  activate: Effect.succeed([
    implementFeatureOperation(
      indexRead,
      Effect.fn("IndexProgress.read")(function* () {
        const invocation = yield* FeatureInvocation;
        const snapshot = yield* invocation.readDomainSnapshot(indexDomain.localId);
        return yield* decodeStateEffect(snapshot.state).pipe(Effect.orDie);
      }),
    ),
  ]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureInvocation,
  FeatureTaskContext,
  FeatureResources,
  effectGen: Effect.gen,
  contextService: Context.Service,
};
