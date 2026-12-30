// oxlint-disable effecttsgo/node-builtin-import -- runs the installed command as an agent's shell does.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as AgentCommands from "./AgentCommands.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const windows = HostProcess.Platform.defaultValue() === "win32";

const echoScript = `console.log(JSON.stringify({ args: process.argv.slice(2), dir: process.env.T3_AGENT_COMMANDS_DIR }));`;

describe("AgentCommands", () => {
  it.effect.skipIf(windows)(
    "answers a declared program for agents that started before the plugin, until it stops",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3 agent ' $HOME " })
          .pipe(Effect.flatMap(fs.realPath));
        const ownDir = path.join(stateDir, "own");
        yield* fs.makeDirectory(ownDir);
        yield* fs.writeFileString(path.join(ownDir, "tool"), "#!/bin/sh\necho own\n");
        yield* fs.chmod(path.join(ownDir, "tool"), 0o755);
        const folder = path.join(stateDir, "agent-commands");
        yield* fs.makeDirectory(folder);
        yield* fs.writeFileString(path.join(folder, "tool"), "left by a crashed server");

        const service = yield* AgentCommands.make({ stateDir, selected: true });
        const env = service.prepareEnvironment({ PATH: `${ownDir}:/usr/bin:/bin` });
        const run = (...args: string[]) =>
          Effect.promise(() => exec("tool", args, { env })).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
          );
        expect(yield* run()).toBe("own");

        const scope = yield* Scope.make();
        let active = false;
        yield* service
          .install({
            commands: {
              programs: { tool: echoScript },
              reviewShellCommand: (command) => (command === "tool" ? "No." : undefined),
            },
            isActive: () => active,
          })
          .pipe(Scope.provide(scope));
        const args = ["a 'quote' \"and\" $HOME; $(literal)", ""];
        expect(JSON.parse(yield* run(...args))).toEqual({ args, dir: folder });
        expect(service.reviewShellCommand?.("tool")).toBeUndefined();
        active = true;
        expect(service.reviewShellCommand?.("tool")).toBe("No.");
        expect(service.reviewShellCommand?.("other")).toBeUndefined();

        const saved = path.join(stateDir, "saved");
        yield* fs.copyFile(path.join(folder, "tool"), saved);
        yield* Scope.close(scope, Exit.void);
        expect(yield* run()).toBe("own");
        expect(service.reviewShellCommand?.("tool")).toBeUndefined();

        yield* service.install({
          commands: { programs: { tool: echoScript } },
          isActive: () => true,
        });
        expect(JSON.parse(yield* run(...args))).toEqual({ args, dir: folder });
        const stale = yield* Effect.promise(() =>
          exec("/bin/sh", [saved], { env }).then(
            ({ stdout }) => stdout,
            (error: NodeChildProcess.ExecFileException) => error.message,
          ),
        );
        expect(stale).toContain("MODULE_NOT_FOUND");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets an agent work when a review throws, and reviews nothing unselected", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-commands-" });
      const service = yield* AgentCommands.make({ stateDir, selected: true });
      yield* service.install({
        commands: {
          programs: {},
          reviewShellCommand: () => {
            throw new Error("broken");
          },
        },
        isActive: () => true,
      });
      expect(service.reviewShellCommand?.("tool")).toBeUndefined();
      const unselected = yield* AgentCommands.make({ stateDir, selected: false });
      expect(unselected.reviewShellCommand).toBeUndefined();
      expect(unselected.prepareEnvironment({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("replaces the folder of a surrounding T3 Code and keeps a missing PATH missing", () => {
    const next = AgentCommands.withAgentCommandsFolder;
    const nested = {
      PATH: "/outer:/old-shim:/usr/bin",
      T3_AGENT_COMMANDS_DIR: "/outer",
      T3_GH_SHIM_DIR: "/old-shim",
      CUSTOM: "kept",
    };
    const prepared = { PATH: "/mine:/usr/bin", T3_AGENT_COMMANDS_DIR: "/mine", CUSTOM: "kept" };
    expect(next(nested, "/mine", "linux")).toEqual(prepared);
    expect(next(prepared, "/mine", "linux")).toEqual(prepared);
    expect(next(nested, undefined, "darwin")).toEqual({ PATH: "/usr/bin", CUSTOM: "kept" });
    expect(next({ CUSTOM: "kept" }, "/mine", "linux")).toEqual({ CUSTOM: "kept" });
    expect(
      next({ Path: "C:\\Outer;C:\\bin", T3_AGENT_COMMANDS_DIR: "c:\\outer" }, "C:\\mine", "win32"),
    ).toEqual({ Path: "C:\\mine;C:\\bin", T3_AGENT_COMMANDS_DIR: "C:\\mine" });
  });

  it.effect("writes a batch file that runs the script on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-commands-" });
      const service = yield* AgentCommands.make({ stateDir, selected: true });
      yield* service.install({ commands: { programs: { tool: "" } }, isActive: () => true });
      const folder = path.join(stateDir, "agent-commands");
      const directory = (yield* fs.readDirectory(folder)).find((name) =>
        name.startsWith(".commands-"),
      );
      expect(directory).toBeDefined();
      const script = path.join(folder, directory!, "tool.mjs");
      expect(yield* fs.readFileString(path.join(stateDir, "agent-commands", "tool.cmd"))).toContain(
        `"C:\\T3 100%%\\t3.exe" "__plugin-node-script" "${script}" %*`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.ExecutablePath, "C:\\T3 100%\\t3.exe"),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provide(NodeServices.layer),
    ),
  );
});
