import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class WorkerProcessStreams extends Context.Service<
  WorkerProcessStreams,
  {
    readonly open: (
      input: {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly cwd: string;
        readonly env: NodeJS.ProcessEnv;
        readonly stdin: string;
        readonly followup?: Stream.Stream<string>;
      },
      owner: Scope.Scope,
    ) => Stream.Stream<Uint8Array, FeatureResourceError>;
  }
>()("t3/plugins/workerProcessStreams") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const processError = () => new FeatureResourceError({ code: "process" });
  const open: WorkerProcessStreams["Service"]["open"] = (input, owner) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (owner.state._tag === "Closed")
          return yield* new FeatureResourceError({ code: "stale" });
        const output = yield* Queue.bounded<Uint8Array, FeatureResourceError | Cause.Done>(8);
        const run = Effect.gen(function* () {
          const child = yield* spawner
            .spawn(
              ChildProcess.make(input.command, input.args, {
                cwd: input.cwd,
                env: input.env,
                extendEnv: false,
                forceKillAfter: "1 second",
              }),
            )
            .pipe(Effect.catchDefect(() => Effect.fail(processError())));
          const launch = Stream.make(input.stdin);
          const write = Stream.run(
            Stream.encodeText(input.followup ? Stream.concat(launch, input.followup) : launch),
            child.stdin,
          );
          const exit = child.exitCode.pipe(
            Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(processError()))),
          );
          yield* child.stdout.pipe(
            Stream.merge(Stream.fromEffectDrain(Stream.runDrain(child.stderr))),
            Stream.merge(Stream.fromEffectDrain(write), {
              haltStrategy: input.followup === undefined ? "both" : "left",
            }),
            Stream.concat(Stream.fromEffectDrain(exit)),
            Stream.mapError(processError),
            Stream.runIntoQueue(output),
          );
        }).pipe(
          Effect.scoped,
          Effect.catch(() => Queue.fail(output, processError())),
        );
        const fiber = yield* Effect.acquireRelease(Effect.forkIn(run, owner), Fiber.interrupt);
        fiber.addObserver(() => Queue.endUnsafe(output));
        return Stream.fromQueue(output);
      }),
    );
  return WorkerProcessStreams.of({ open });
});

export const layer = Layer.effect(WorkerProcessStreams, make);
