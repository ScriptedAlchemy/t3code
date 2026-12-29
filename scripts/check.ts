#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { pnpmCommand } from "./check-changed-command.ts";

const check = Command.make(
  "check",
  {
    paths: Argument.String("path").pipe(Argument.variadic()),
    skipFormat: Flag.Boolean("no-fmt").pipe(Flag.withDefault(false)),
    fix: Flag.Boolean("fix").pipe(Flag.withDefault(false)),
  },
  ({ paths, skipFormat, fix }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Forward the same literal paths to each tool, including on Windows. Report
      // all diagnostics in one invocation even if a previous tool found errors.
      const run = (args: string[]) =>
        Effect.scoped(
          Effect.gen(function* () {
            const [command, argv] = pnpmCommand(["exec", ...args, ...paths]);
            const child = yield* spawner.spawn(
              ChildProcess.make(command, argv, { stdout: "inherit", stderr: "inherit" }),
            );
            const status = yield* child.exitCode;
            if (status !== 0) process.exitCode = status;
          }),
        );
      if (!skipFormat)
        yield* run(["oxfmt", "--config", "oxfmt.config.ts", ...(fix ? [] : ["--check"])]);
      const update = fix ? ["--fix"] : [];
      yield* run(["rs", "lint", ...update]);
      yield* run([
        "effect-tsgo",
        "oxlint",
        "--config",
        "oxlint.config.ts",
        "--type-aware",
        "--type-check",
        ...update,
      ]);
    }),
);

if (import.meta.main) {
  Command.run(check, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
