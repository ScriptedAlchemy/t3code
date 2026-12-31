import {
  AGENT_COMMANDS_DIR_ENV,
  type FeatureAgentCommands,
} from "@t3tools/plugin-api/feature-server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  agentPathFolder,
  leftoverCommandTrees,
  retiredCommandFiles,
} from "./agentCommandsDecisions.ts";
import { resolvePluginNodeProcess } from "./pluginNodeProcess.ts";

/** T3 Code releases that built the `gh` launcher in named its folder here. */
const RETIRED_DIR_ENV = "T3_GH_SHIM_DIR";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const quoteBatch = (value: string) => `"${value.replaceAll("%", "%%")}"`;

/** Puts `folder` first on PATH, in place of a folder that a surrounding T3 Code put there. */
export function withAgentCommandsFolder(
  environment: NodeJS.ProcessEnv,
  folder: string | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => (windows ? entry.toLowerCase() : entry);
  const key = windows
    ? (Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  const { [AGENT_COMMANDS_DIR_ENV]: previous, [RETIRED_DIR_ENV]: retired, ...next } = environment;
  const inherited = next[key];
  if (inherited === undefined) return next;
  const dropped = new Set(
    [folder, previous, retired].flatMap((entry) => (entry ? [normalize(entry)] : [])),
  );
  const entries = inherited.split(delimiter).filter((entry) => !dropped.has(normalize(entry)));
  if (folder === undefined) return { ...next, [key]: entries.join(delimiter) };
  return {
    ...next,
    [key]: [folder, ...entries].join(delimiter),
    [AGENT_COMMANDS_DIR_ENV]: folder,
  };
}

export interface StagedCommands {
  readonly publish: Effect.Effect<void, PlatformError.PlatformError>;
  readonly retire: Effect.Effect<void>;
}

interface InstalledCommands {
  readonly commands: FeatureAgentCommands;
  readonly isActive: () => boolean;
}

/**
 * Providers build their environment before plugins activate. The saved selection therefore decides
 * whether agents get the folder, and activation decides what is in it: until then, and after the
 * plugin stops, a name resolves to the agent's own program.
 */
export class AgentCommands extends Context.Service<
  AgentCommands,
  {
    readonly prepareEnvironment: (environment: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    /** Absent when no selected plugin declares agent commands. */
    readonly reviewShellCommand?: (command: string) => string | undefined;
    /** Prepare privately while the host still checks the selection and dependencies. */
    readonly stage: (
      installed: InstalledCommands,
    ) => Effect.Effect<StagedCommands, PlatformError.PlatformError, Scope.Scope>;
    /** Adds the programs until the scope closes. */
    readonly install: (
      installed: InstalledCommands,
    ) => Effect.Effect<void, PlatformError.PlatformError, Scope.Scope>;
  }
>()("t3/plugins/AgentCommands") {}

export const make = Effect.fn("AgentCommands.make")(function* (input: {
  readonly stateDir: string;
  readonly selected: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const node = yield* resolvePluginNodeProcess();
  const root = path.join(input.stateDir, "agent-commands");
  // Only startup owns the whole tree. Agents can keep their PATH beyond this server's lifetime.
  for (const leftover of leftoverCommandTrees(root)) {
    yield* fs.remove(leftover, { recursive: true, force: true }).pipe(Effect.ignore);
  }
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  const folder = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "server-" });
  const active = new Set<InstalledCommands>();

  const changes = yield* Semaphore.make(1);
  const owners = new Map<string, string>();

  const stage = Effect.fn("AgentCommands.stage")(function* (installed: InstalledCommands) {
    const parent = yield* Effect.scope;
    // Scope.close marks a scope closed before its file removals finish. Rollback,
    // retirement and parent shutdown must all wait for the same cleanup.
    const scope = yield* Scope.make();
    const cleanup = yield* Effect.cached(Scope.close(scope, Exit.void));
    const retire = Effect.uninterruptible(cleanup);
    yield* Scope.addFinalizer(parent, retire);
    const closed = () => parent.state._tag === "Closed" || scope.state._tag === "Closed";
    if (closed()) return { publish: Effect.void, retire };
    return yield* Effect.gen(function* () {
      // A launcher already read by a shell must never resolve a later installation's script.
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: folder,
        prefix: ".commands-",
      });
      // If unlink stays busy, move the file out of reach of saved launchers before
      // the scope removes its staging directory.
      const remove = (file: string) =>
        fs.remove(file, { force: true }).pipe(
          Effect.retry({ times: 1 }),
          Effect.catch(() => fs.rename(file, path.join(directory, path.basename(file)))),
          Effect.catch(() => Effect.logWarning("Could not retire a plugin command file.")),
        );
      const commits: Array<Effect.Effect<void, PlatformError.PlatformError>> = [];
      for (const [name, source] of Object.entries(installed.commands.programs)) {
        // Wrappers skip import.meta.dirname on PATH to find the underlying command.
        // Keep their private script beside the launcher, with a fresh name per install.
        const stagedScript = path.join(directory, `${name}.mjs`);
        const script = `${directory}-${name}.mjs`;
        const command = [node.command, ...node.args, script];
        const windows = platform === "win32";
        const filename = windows ? `${name}.cmd` : name;
        const temporary = path.join(directory, filename);
        const launcher = path.join(folder, filename);
        const contents = windows
          ? `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${command.map(quoteBatch).join(" ")} %*\r\n`
          : `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${command.map(quoteShell).join(" ")} "$@"\n`;
        yield* fs.writeFileString(stagedScript, source, { mode: 0o600 });
        yield* fs.writeFileString(temporary, contents);
        yield* fs.chmod(temporary, windows ? 0o644 : 0o755);
        // Register before rename so close waits even if publication is still in flight.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const file of retiredCommandFiles(script, launcher, owners.get(launcher))) {
              if (file === launcher) owners.delete(launcher);
              yield* remove(file);
            }
          }).pipe(changes.withPermit),
        );
        commits.push(
          Effect.gen(function* () {
            if (closed()) return;
            yield* fs.rename(stagedScript, script);
            if (closed()) return;
            yield* fs.rename(temporary, launcher);
            const previous = owners.get(launcher);
            owners.set(launcher, script);
            // A shell may have saved the previous launcher before replacement.
            if (previous) yield* remove(previous);
          }).pipe(Effect.uninterruptible, changes.withPermit),
        );
      }
      const publish = yield* Effect.cached(
        Effect.gen(function* () {
          yield* Effect.all(commits, { discard: true });
          if (closed()) return;
          yield* Effect.acquireRelease(
            Effect.sync(() => active.add(installed)),
            () => Effect.sync(() => active.delete(installed)),
          );
        }).pipe(
          Scope.provide(scope),
          Effect.onError(() => retire),
        ),
      );
      return { publish, retire };
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => retire),
    );
  });

  return AgentCommands.of({
    prepareEnvironment: (environment) =>
      withAgentCommandsFolder(environment, agentPathFolder(input.selected, folder), platform),
    ...(input.selected && {
      reviewShellCommand: (command) => {
        for (const { commands, isActive } of active) {
          if (!isActive()) continue;
          try {
            const refusal: unknown = commands.reviewShellCommand?.(command);
            if (typeof refusal === "string" && refusal !== "") return refusal;
          } catch {
            // A broken review must not stop the agent from working.
          }
        }
        return undefined;
      },
    }),
    stage,
    install: Effect.fn("AgentCommands.install")(function* (installed) {
      const staged = yield* stage(installed);
      yield* staged.publish;
    }),
  });
});
