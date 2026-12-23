import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  SERVER_EXIT_CODE_RESTART_REQUESTED,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import { endOnRequestedRestart } from "./requestedRestart.ts";
import * as ServerRestart from "./serverRestart.ts";

const setup = Effect.gen(function* () {
  const replied = yield* Deferred.make<void>();
  const supervised = yield* Deferred.make<void>();
  const server = Effect.gen(function* () {
    yield* (yield* ServerRestart.ServerRestart).request;
    yield* Deferred.succeed(replied, undefined);
    return yield* Effect.never;
  }).pipe(
    Effect.provide(
      ServerRestart.layer.pipe(
        Layer.provide(
          Layer.succeed(
            DatabaseStorage.ServerRestart,
            Deferred.succeed(supervised, undefined).pipe(Effect.asVoid),
          ),
        ),
      ),
    ),
  );
  return { replied, supervised, server };
});

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-restart-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect("a restart asks the desktop app to relaunch, after replying", () =>
  Effect.gen(function* () {
    const { replied, supervised, server } = yield* setup;
    const run = yield* endOnRequestedRestart(server).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
    yield* TestClock.adjust("500 millis");
    let exitCode: number | undefined;
    Runtime.defaultTeardown(yield* Fiber.await(run), (code) => {
      exitCode = code;
    });
    assert.equal(exitCode, SERVER_EXIT_CODE_RESTART_REQUESTED);
    assert.isFalse(yield* Deferred.isDone(supervised));
    // Without it, shutdown releases the T3 Connect tunnel.
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const marker = (yield* Path.Path).join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
    assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(marker));
  }).pipe(Effect.provide(layer)),
);

it.effect("a background service stops as its supervisor expects", () =>
  Effect.gen(function* () {
    const { replied, supervised, server } = yield* setup;
    yield* server.pipe(Effect.forkChild);
    yield* Deferred.await(replied);
    yield* TestClock.adjust("500 millis");
    yield* Deferred.await(supervised);
  }).pipe(Effect.provide(layer)),
);
