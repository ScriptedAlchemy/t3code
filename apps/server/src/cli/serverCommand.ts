import * as NodeUtil from "node:util";

import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatHostForUrl } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";

import { endOnRequestedRestart } from "../cloud/requestedRestart.ts";
import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import { PortInUseError } from "../desktopPort.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runServer } from "../serverStartup.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { markServerRunning } from "./serverStop.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(
  function* (
    flags: CliServerFlags,
    options?: {
      readonly startupPresentation?: ServerConfig.StartupPresentation;
      readonly forceAutoBootstrapProjectFromCwd?: boolean;
      readonly rejectRunningServer?: boolean;
    },
  ) {
    // First: a supervisor can also stop the server while it is still starting.
    yield* markServerRunning;
    const platform = yield* HostProcess.Platform;
    // Before config resolution, which claims a port and creates directories. serverStartup.ts loads
    // the application later, while the login shell runs. Windows has no login shell to wait for, and
    // loading modules beside its registry PATH read can use up that read's timeout.
    const [DatabaseMaintenance] = yield* Effect.promise(() =>
      Promise.all([
        import("../persistence/DatabaseMaintenance.ts"),
        platform === "win32" ? import("../server.ts") : undefined,
      ]),
    );
    const logLevel = yield* GlobalFlag.LogLevel;
    const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
    const config = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
    // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
    if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
      return yield* new CliError.UserError({
        cause:
          "Project paths cannot end in whitespace. Rename the folder or start T3 Code from another directory.",
      });
    }
    const startedByDesktop =
      config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    const server = runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config));
    const run = Effect.raceFirst(
      // Inside the reclaim, so a restart requested while it runs cannot cut it short.
      DatabaseMaintenance.withReclaimOnExit(
        config,
        startedByDesktop ? endOnRequestedRestart(server) : server,
      ),
      awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
    );
    if (!startedByDesktop) {
      return yield* run.pipe(
        // Its own message is empty; the system error under it has the address and the reason.
        Effect.catchTags({
          ServeError: (error) => {
            const { address, code, errno, hostname, port } = error.cause as NodeJS.ErrnoException &
              Partial<Record<"address" | "hostname" | "port", string | number>>;
            const host = address ?? hostname;
            const at = port === undefined ? host : `${formatHostForUrl(String(host))}:${port}`;
            const reason = errno
              ? ` on ${at}: ${NodeUtil.getSystemErrorMessage(errno)} (${code})`
              : "";
            return new CliError.UserError({
              cause: error,
              userMessage: `Could not start the server${reason}. Choose another address with --port or --host.`,
            });
          },
        }),
      );
    }
    if (platform === "win32") {
      // Only the desktop parent owns the write end of this otherwise unused pipe.
      const shutdown = () => {
        process.emit("SIGTERM");
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.stdin.once("data", shutdown);
        }),
        () =>
          Effect.sync(() => {
            process.stdin.off("data", shutdown);
            process.stdin.pause();
          }),
      );
    }
    return yield* stopOnLauncherLoss(run).pipe(
      Effect.catchTags({
        MigrationError: (cause) =>
          Effect.fail(cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause),
        ServeError: (error) =>
          Effect.fail(
            Predicate.hasProperty(error.cause, "code") && error.cause.code === "EADDRINUSE"
              ? new PortInUseError({ port: config.port })
              : error,
          ),
      }),
    );
  },
  Effect.provideService(References.LogToStderr, false),
);

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "t3 --help" for commands or an explicit path such as "t3 ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `t3`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run T3 Code in this terminal, with no browser."),
  Command.withDescription(
    "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
