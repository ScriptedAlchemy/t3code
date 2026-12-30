import {
  AGENT_COMMANDS_DIR_ENV,
  type FeatureAgentCommands,
} from "@t3tools/plugin-api/feature-server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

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
  const folder = path.join(input.stateDir, "agent-commands");
  // A server that crashed leaves its scripts behind.
  yield* fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore);
  const active = new Set<InstalledCommands>();

  return AgentCommands.of({
    prepareEnvironment: (environment) =>
      withAgentCommandsFolder(environment, input.selected ? folder : undefined, platform),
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
    install: Effect.fn("AgentCommands.install")(function* (installed) {
      yield* fs.makeDirectory(folder, { recursive: true });
      const scope = yield* Effect.scope;
      const closed = () => scope.state._tag === "Closed";
      if (closed()) return;
      // A launcher already read by a shell must never resolve a later installation's script.
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: folder,
        prefix: ".commands-",
      });
      for (const [name, source] of Object.entries(installed.commands.programs)) {
        const script = path.join(directory, `${name}.mjs`);
        const command = [node.command, ...node.args, script];
        const windows = platform === "win32";
        const filename = windows ? `${name}.cmd` : name;
        const temporary = path.join(directory, filename);
        const launcher = path.join(folder, filename);
        const contents = windows
          ? `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${command.map(quoteBatch).join(" ")} %*\r\n`
          : `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${command.map(quoteShell).join(" ")} "$@"\n`;
        yield* fs.writeFileString(script, source);
        yield* fs.writeFileString(temporary, contents);
        yield* fs.chmod(temporary, windows ? 0o644 : 0o755);
        if (closed()) return;
        yield* Effect.acquireRelease(
          fs.rename(temporary, launcher),
          // Withdraw the script first. A process that already opened it belongs to the agent.
          () =>
            fs
              .remove(script, { force: true })
              .pipe(
                Effect.ignore,
                Effect.andThen(fs.remove(launcher, { force: true }).pipe(Effect.ignore)),
              ),
        );
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => active.add(installed)),
        () => Effect.sync(() => active.delete(installed)),
      );
    }),
  });
});
