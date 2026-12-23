import { DESKTOP_UPDATE_RESTART_MARKER_FILE, ServerRestartError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as ProcessRunner from "../processRunner.ts";
import { RequestedRestart } from "./requestedRestart.ts";
import { SERVICE_UNIT_ENV } from "./serviceProtocol.ts";

/**
 * Whether something starts this server again after it exits. As in runServerCommand, only the
 * desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
 */
export const hasSupervisor = (
  config: Pick<ServerConfig.ServerConfig["Service"], "mode" | "desktopBootstrapToken">,
  launcherManaged: boolean,
) => launcherManaged || (config.mode === "desktop" && config.desktopBootstrapToken !== undefined);

export class ServerRestart extends Context.Service<
  ServerRestart,
  {
    /** Returns before the server stops, so the caller gets its answer. */
    readonly request: Effect.Effect<void, ServerRestartError>;
  }
>()("t3/cloud/serverRestart") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const unit = (yield* HostProcess.Environment)[SERVICE_UNIT_ENV];
  const supervised = yield* DatabaseStorage.ServerRestart;
  const requested = yield* RequestedRestart;
  const restart =
    supervised !== null && requested !== null
      ? Deferred.succeed(requested, undefined).pipe(Effect.asVoid)
      : supervised;

  return ServerRestart.of({
    request: Effect.gen(function* () {
      if (restart === null) {
        return yield* new ServerRestartError({
          reason: "Nothing starts this server again after it stops. Restart it on its machine.",
        });
      }
      // systemd counts these starts as crashes and gives up after five in five minutes.
      if (unit?.endsWith(".service")) {
        yield* runner
          .run({
            command: "systemctl",
            args: ["--user", "reset-failed", unit],
            timeout: "5 seconds",
          })
          .pipe(Effect.ignore({ log: true }));
      }
      // Shutdown otherwise releases the T3 Connect tunnel, and a new one takes minutes to resolve.
      const runtimeDir = path.join(config.baseDir, "runtime");
      yield* fs.makeDirectory(runtimeDir, { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(path.join(runtimeDir, DESKTOP_UPDATE_RESTART_MARKER_FILE), "", {
            mode: 0o600,
          }),
        ),
        Effect.ignore({ log: true }),
      );
      yield* Effect.logInfo("Restarting on request");
      yield* restart.pipe(Effect.delay("500 millis"), Effect.forkDetach);
    }).pipe(Effect.withSpan("ServerRestart.request")),
  });
});

export const layer = Layer.effect(ServerRestart, make).pipe(Layer.provide(ProcessRunner.layer));
