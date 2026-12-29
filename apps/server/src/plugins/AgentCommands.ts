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

  const write = Effect.fnUntraced(function* (name: string, contents: string, mode: number) {
    const temporary = yield* fs.makeTempFile({ directory: folder, prefix: "command-" });
    yield* fs.writeFileString(temporary, contents);
    yield* fs.chmod(temporary, mode);
    yield* fs.rename(temporary, path.join(folder, name));
    yield* Effect.addFinalizer(() =>
      fs.remove(path.join(folder, name), { force: true }).pipe(Effect.ignore),
    );
  });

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
      for (const [name, source] of Object.entries(installed.commands.programs)) {
        const script = `${name}.mjs`;
        const command = [node.command, ...node.args, path.join(folder, script)];
        yield* write(script, source, 0o644);
        yield* platform === "win32"
          ? write(
              `${name}.cmd`,
              `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${command.map(quoteBatch).join(" ")} %*\r\n`,
              0o644,
            )
          : write(
              name,
              `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${command.map(quoteShell).join(" ")} "$@"\n`,
              0o755,
            );
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => active.add(installed)),
        () => Effect.sync(() => active.delete(installed)),
      );
    }),
  });
});
