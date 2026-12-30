// oxlint-disable effecttsgo/node-builtin-import -- runs the installed command as an agent's shell does.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";

import * as AgentCommands from "./AgentCommands.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const windows = HostProcess.Platform.defaultValue() === "win32";

// A wrapper such as managed-gh skips its own directory when calling the agent's executable.
const echoScript = `
  import { execFileSync } from "node:child_process";
  import { delimiter } from "node:path";
  if (process.env.REENTERED) throw new Error("The wrapper called itself.");
  const PATH = process.env.PATH.split(delimiter).filter(entry => entry !== import.meta.dirname).join(delimiter);
  const forwarded = execFileSync("tool", [], { env: { PATH, REENTERED: "1" }, encoding: "utf8" }).trim();
  console.log(JSON.stringify({ args: process.argv.slice(2), dir: process.env.T3_AGENT_COMMANDS_DIR, forwarded }));
`;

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
        const root = path.join(stateDir, "agent-commands");
        yield* fs.makeDirectory(root);
        yield* fs.writeFileString(path.join(root, "tool"), "left by a crashed server");

        let busyScript: string | undefined;
        const lifetime = yield* Scope.fork(yield* Effect.scope);
        const service = yield* AgentCommands.make({ stateDir, selected: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (file, options) =>
              Effect.suspend(() => {
                if (file.endsWith(".mjs")) busyScript ??= file;
                if (file === busyScript) {
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "Busy",
                      module: "FileSystem",
                      method: "remove",
                    }),
                  );
                }
                return fs.remove(file, options);
              }),
          }),
          Scope.provide(lifetime),
        );
        const env = service.prepareEnvironment({ PATH: `${ownDir}:/usr/bin:/bin` });
        const folder = env.T3_AGENT_COMMANDS_DIR!;
        expect(yield* fs.exists(path.join(root, "tool"))).toBe(false);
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
        expect(JSON.parse(yield* run(...args))).toEqual({ args, dir: folder, forwarded: "own" });
        expect(service.reviewShellCommand?.("tool")).toBeUndefined();
        active = true;
        expect(service.reviewShellCommand?.("tool")).toBe("No.");
        expect(service.reviewShellCommand?.("other")).toBeUndefined();

        const saved = path.join(stateDir, "saved");
        yield* fs.copyFile(path.join(folder, "tool"), saved);
        yield* Scope.close(scope, Exit.void);
        expect(yield* run()).toBe("own");
        expect(service.reviewShellCommand?.("tool")).toBeUndefined();

        const runSaved = () =>
          Effect.promise(() =>
            exec("/bin/sh", [saved], { env }).then(
              ({ stdout }) => stdout,
              (error: NodeChildProcess.ExecFileException) => error.message,
            ),
          );
        const older = yield* Scope.fork(yield* Effect.scope);
        yield* service
          .install({
            commands: {
              programs: {
                tool: `console.log("loaded");
                  if (process.argv[2] === "wait") process.stdin.on("end", () => console.log("finished")).resume();`,
              },
            },
            isActive: () => true,
          })
          .pipe(Scope.provide(older));
        expect(busyScript).toBeDefined();
        expect(yield* runSaved()).toContain("MODULE_NOT_FOUND");
        yield* fs.copyFile(path.join(folder, "tool"), saved);
        const running = exec("tool", ["wait"], { env });
        yield* Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.race([
              new Promise<void>((resolve) => running.child.stdout!.once("data", () => resolve())),
              running,
            ]),
          );
          const late = yield* Scope.fork(yield* Effect.scope);
          const replacement = {
            commands: { programs: { tool: echoScript } },
            isActive: () => true,
          };
          yield* service.install(replacement).pipe(Scope.provide(late));
          expect(yield* runSaved()).toContain("MODULE_NOT_FOUND");
          yield* Scope.close(older, Exit.void);
          expect(JSON.parse(yield* run(...args))).toEqual({ args, dir: folder, forwarded: "own" });
          yield* Scope.close(lifetime, Exit.void);
          expect(yield* fs.exists(folder)).toBe(false);
          const next = yield* AgentCommands.make({ stateDir, selected: true });
          const nextEnv = next.prepareEnvironment(env);
          yield* next.install(replacement);
          expect(yield* run()).toBe("own");
          yield* Scope.close(late, Exit.void);
          const result = yield* Effect.promise(() => exec("tool", args, { env: nextEnv }));
          expect(JSON.parse(result.stdout)).toEqual({
            args,
            dir: nextEnv.T3_AGENT_COMMANDS_DIR,
            forwarded: "own",
          });
        }).pipe(Effect.ensuring(Effect.sync(() => running.child.stdin?.end())));
        expect((yield* Effect.promise(() => running)).stdout.trim()).toBe("loaded\nfinished");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "withdraws a partially installed command on interruption with its scope still open",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-commands-" });
        const service = yield* AgentCommands.make({ stateDir, selected: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, ...args) =>
              file.endsWith("second.mjs") ? Effect.interrupt : fs.writeFileString(file, ...args),
          }),
        );
        const result = yield* Effect.exit(
          service.install({
            commands: { programs: { first: echoScript, second: echoScript } },
            isActive: () => true,
          }),
        );
        expect(Exit.hasInterrupts(result)).toBe(true);
        const folder = service.prepareEnvironment({ PATH: "/bin" }).T3_AGENT_COMMANDS_DIR!;
        expect(yield* fs.readDirectory(folder)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "joins publication rollback before either retirement or activation cleanup returns",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const removing = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const service = yield* AgentCommands.make({ stateDir, selected: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              path.basename(to) === (windows ? "second.cmd" : "second")
                ? Effect.interrupt
                : fs.rename(from, to),
            remove: (file, options) =>
              file.endsWith("-first.mjs")
                ? Deferred.succeed(removing, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(fs.remove(file, options)),
                  )
                : fs.remove(file, options),
          }),
        );
        const parent = yield* Scope.fork(yield* Effect.scope);
        const staged = yield* service
          .stage({ commands: { programs: { first: "", second: "" } }, isActive: () => true })
          .pipe(Scope.provide(parent));
        const publishing = yield* Effect.forkChild(Effect.exit(staged.publish));
        yield* Deferred.await(removing);
        const retiring = yield* Effect.forkChild(staged.retire, { startImmediately: true });
        const closing = yield* Effect.forkChild(Scope.close(parent, Exit.void), {
          startImmediately: true,
        });
        const early = [retiring.pollUnsafe(), closing.pollUnsafe()];
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(retiring);
        yield* Fiber.join(closing);
        expect(Exit.hasInterrupts(yield* Fiber.join(publishing))).toBe(true);
        expect(early).toEqual([undefined, undefined]);
        const folder = service.prepareEnvironment({ PATH: "" }).T3_AGENT_COMMANDS_DIR!;
        expect(yield* fs.readDirectory(folder)).toEqual([]);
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
      const folder = service.prepareEnvironment({ PATH: "C:\\bin" }).T3_AGENT_COMMANDS_DIR!;
      const name = (yield* fs.readDirectory(folder)).find((entry) => entry.endsWith(".mjs"));
      expect(name).toBeDefined();
      const script = path.join(folder, name!);
      expect(yield* fs.readFileString(path.join(folder, "tool.cmd"))).toContain(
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
