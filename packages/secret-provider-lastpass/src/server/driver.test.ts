import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeSyntheticLastPass,
  syntheticPassword,
  syntheticUnusedValue,
  type SyntheticLastPassScenario,
} from "../../scripts/syntheticLpass.ts";
import { makeLastPassDriver } from "./driver.ts";

const reference = "lastpass://123456789/password";
const serializeLogEvent = (event: Logger.Options<unknown>) =>
  JSON.stringify(Logger.formatStructured.log(event));

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))(
  "LastPass synthetic executable",
  (it) => {
    it.effect(
      "reads only the selected fields from an exact item and checks the account twice",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeSyntheticLastPass();
          const driver = makeLastPassDriver(fixture.policy);
          const values = yield* driver.read(fixture.config, [
            reference,
            "lastpass://123456789/username",
            "lastpass://123456789/note",
          ]);
          assert.deepStrictEqual(values, [
            syntheticPassword,
            "synthetic-user",
            "synthetic-note\n\n",
          ]);
          const calls = yield* fixture.invocations;
          assert.deepStrictEqual(
            calls.map((call) => call.args),
            [
              ["--version"],
              ["status", "--color=never"],
              ["show", "--sync=no", "--json", "--color=never", "--", "123456789"],
              ["status", "--color=never"],
            ],
          );
          for (const call of calls) {
            assert.strictEqual(call.stdinBytes, 0);
            assert.deepStrictEqual(call.env, {
              LPASS_HOME: fixture.profile,
              LPASS_DISABLE_PINENTRY: "1",
              LANG: "C",
              LC_ALL: "C",
            });
          }
        }),
    );

    it.effect("does not inherit prompt helpers or other parent environment values", () =>
      Effect.gen(function* () {
        const fixture = yield* makeSyntheticLastPass();
        const names = ["LPASS_ASKPASS", "LPASS_PINENTRY", "T3_LASTPASS_TEST_PARENT_VALUE"] as const;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const name of names) vi.stubEnv(name, "synthetic-parent-value");
          }),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );
        const values = yield* makeLastPassDriver(fixture.policy).read(fixture.config, [reference]);
        assert.deepStrictEqual(values, [syntheticPassword]);
        for (const call of yield* fixture.invocations)
          for (const name of names) assert.isFalse(Object.hasOwn(call.env, name));
      }),
    );

    it.effect(
      "refuses locked, wrong-account and mismatched-version profiles before reading an item",
      () =>
        Effect.gen(function* () {
          const cases: ReadonlyArray<SyntheticLastPassScenario> = [
            { locked: true },
            { account: "another@example.test" },
            { version: "1.6.1" },
            { version: "1.6.3" },
          ];
          for (const scenario of cases) {
            const fixture = yield* makeSyntheticLastPass(scenario);
            const values = yield* makeLastPassDriver(fixture.policy).read(fixture.config, [
              reference,
            ]);
            assert.deepStrictEqual(values, [undefined]);
            assert.isFalse((yield* fixture.invocations).some((call) => call.args[0] === "show"));
          }
        }),
    );

    it.effect(
      "does not execute any command for unconfigured profiles, absent policy or invalid references",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeSyntheticLastPass();
          for (const config of [
            { ...fixture.config, profile: "missing" },
            { ...fixture.config, profile: "constructor" },
          ]) {
            assert.deepStrictEqual(
              yield* makeLastPassDriver(fixture.policy).read(config, [reference]),
              [undefined],
            );
          }
          assert.deepStrictEqual(
            yield* makeLastPassDriver(undefined).read(fixture.config, [reference]),
            [undefined],
          );
          assert.deepStrictEqual(
            yield* makeLastPassDriver(fixture.policy).read(fixture.config, [reference + "\n"]),
            [undefined],
          );
          assert.deepStrictEqual(
            yield* makeLastPassDriver({
              ...fixture.policy,
              binary: fixture.binary + ".missing",
            }).read(fixture.config, [reference]),
            [undefined],
          );
          assert.deepStrictEqual(yield* fixture.invocations, []);
        }),
    );

    it.effect("rejects profile overrides and plaintext keys without starting the CLI", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        for (const name of ["env", "alias.show", "alias.status", "plaintext_key"]) {
          const fixture = yield* makeSyntheticLastPass();
          yield* fs.writeFileString(`${fixture.profile}/${name}`, "synthetic override");
          const values = yield* makeLastPassDriver(fixture.policy).read(fixture.config, [
            reference,
          ]);
          assert.deepStrictEqual(values, [undefined]);
          assert.deepStrictEqual(yield* fixture.invocations, []);
        }
      }),
    );

    it.effect(
      "rejects a name fallback, extra items, malformed JSON and oversized or invalid UTF-8 output",
      () =>
        Effect.gen(function* () {
          const cases: ReadonlyArray<SyntheticLastPassScenario> = [
            { items: [{ id: "987654321", password: "wrong-item-value" }] },
            {
              items: [
                { id: "123456789", password: "one" },
                { id: "987654321", password: "two" },
              ],
            },
            { items: [] },
            { stdout: "Multiple matches found.\n123456789 [id: 987654321]\n" },
            { items: [{ id: "123456789", password: 7 }] },
            { stdoutBytes: 600 * 1024 },
            { rawBytes: [0xc3, 0x28] },
          ];
          for (const scenario of cases) {
            const fixture = yield* makeSyntheticLastPass(scenario);
            assert.deepStrictEqual(
              yield* makeLastPassDriver(fixture.policy).read(fixture.config, [reference]),
              [undefined],
            );
          }
        }),
    );

    it.effect(
      "discards a result when the profile locks, changes account or gains an override during the read",
      () =>
        Effect.gen(function* () {
          const cases: ReadonlyArray<SyntheticLastPassScenario> = [
            { afterRead: { locked: true } },
            { afterRead: { account: "another@example.test" } },
            { overrideAfterRead: "env" },
          ];
          for (const scenario of cases) {
            const fixture = yield* makeSyntheticLastPass(scenario);
            assert.deepStrictEqual(
              yield* makeLastPassDriver(fixture.policy).read(fixture.config, [reference]),
              [undefined],
            );
          }
        }),
    );

    it.effect(
      "does not cache values and does not log CLI output, unused fields or reprompt errors",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeSyntheticLastPass();
          const driver = makeLastPassDriver(fixture.policy);
          assert.deepStrictEqual(yield* driver.read(fixture.config, [reference]), [
            syntheticPassword,
          ]);
          yield* fixture.writeScenario({ locked: true });
          assert.deepStrictEqual(yield* driver.read(fixture.config, [reference]), [undefined]);
          yield* fixture.writeScenario({
            showExit: 1,
            stderr: "synthetic-master-password-reprompt-secret",
            stdout: "synthetic-failed-command-secret",
          });
          const logs: string[] = [];
          const logger = Logger.layer([
            Logger.make<unknown, void>((event) => {
              logs.push(serializeLogEvent(event));
            }),
          ]);
          assert.deepStrictEqual(
            yield* driver.read(fixture.config, [reference]).pipe(Effect.provide(logger)),
            [undefined],
          );
          assert.isAbove(logs.length, 0);
          const serialized = logs.join("\n");
          for (const value of [
            syntheticPassword.trim(),
            syntheticUnusedValue,
            "synthetic-master-password-reprompt-secret",
            "synthetic-failed-command-secret",
          ]) {
            assert.notInclude(serialized, value);
          }
          assert.isFalse((yield* fixture.invocations).some((call) => call.args[0] === "login"));
        }),
    );

    it.effect("closes its actual child process when the read is interrupted or times out", () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        for (const timedOut of [false, true]) {
          const fixture = yield* makeSyntheticLastPass({ hangOn: "version" });
          const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
          const observed = ChildProcessSpawner.make((command) =>
            spawner.spawn(command).pipe(Effect.tap((child) => Deferred.succeed(started, child))),
          );
          const fiber = yield* makeLastPassDriver(fixture.policy)
            .read(fixture.config, [reference])
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
              Effect.forkChild,
            );
          const child = yield* Deferred.await(started);
          if (timedOut) {
            yield* TestClock.adjust("31 seconds");
            assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined]);
          } else {
            yield* Fiber.interrupt(fiber);
          }
          assert.isFalse(yield* child.isRunning);
        }
      }),
    );
  },
);
