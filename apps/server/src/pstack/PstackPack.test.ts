import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as FileSystem from "effect/FileSystem";
import * as PstackPack from "./PstackPack.ts";
import { PSTACK_LAYOUT_VERSION } from "./providerContract.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { claudeProvider, makeFixture } from "./PstackPack.testkit.ts";

it.layer(NodeServices.layer)("PstackPack", (it) => {
  it.effect("never serves a built-in pack left on disk, and installing replaces it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const packDir = `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
      const modelsPath = `${fixture.stateDir}/pstack/models.md`;
      const choices = "# budget: large\narchitect runners: auto, inherit-parent\n";
      const input = {
        text: "$pstack:architect",
        records: [],
        projectId: ProjectId.make("pack-test"),
      };
      // The same bytes, as a T3 version with pstack built in left them: a hash and no plugin release.
      for (const [name, text] of fixture.plugin.files) {
        yield* fs.makeDirectory(`${packDir}/${name}`.replace(/\/[^/]+$/, ""), { recursive: true });
        yield* fs.writeFileString(`${packDir}/${name}`, text);
      }
      yield* fs.writeFileString(`${packDir}/.t3-pstack-hash`, fixture.plugin.hash());
      yield* fs.writeFileString(modelsPath, choices);
      const installed = fixture.plugin.entry!;
      const { generation: _generation, ...stopped } = { ...installed, available: false };
      const startup = { phase: "load", canRetry: false } as const;
      yield* Effect.gen(function* () {
        const pack = yield* PstackPack.PstackPack;
        for (const [entry, advice] of [
          [undefined, "Install pstack in Settings → Plugins"],
          [stopped, "Enable pstack in Settings → Plugins"],
          [{ ...stopped, startup: { ...startup, status: "starting" } }, "still starting"],
          [{ ...stopped, startup: { ...startup, status: "failed" } }, "did not start"],
        ] as const) {
          fixture.plugin.entry = entry;
          assert.isUndefined(yield* pack.catalog);
          const { text } = yield* pack.expandComposer(input, { createdBy: "user" });
          assert.include(text, "$pstack:architect\n\npstack is unavailable: ");
          assert.include(text, advice);
          // Merely naming pstack asks for nothing.
          const mention = { ...input, text: "fix the pstack docs" };
          assert.strictEqual(yield* pack.expandComposer(mention, { createdBy: "user" }), mention);
        }
        fixture.plugin.entry = installed;
        assert.lengthOf((yield* pack.catalog)!, 2);
        assert.include(
          (yield* pack.expandComposer(input, { createdBy: "user" })).text,
          "[1] inherit [2] inherit",
        );
      }).pipe(Effect.provide(fixture.layer));
      assert.equal(
        yield* fs.readFileString(`${packDir}/.t3-pstack-provider`),
        `${installed.pluginId} ${installed.releaseId}`,
      );
      assert.equal(yield* fs.readFileString(modelsPath), choices);
    }),
  );

  it.effect(
    "keeps legacy servers' packs and saved choices while publishing the native layout",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const fs = yield* FileSystem.FileSystem;
        const directory = `${fixture.stateDir}/pstack`;
        const legacy = `${directory}/pack`;
        const setup = "### 5. Write models\n```\narchitect runners: inherit-parent\n```\n";
        const choices = "# budget: large\narchitect runners: auto, inherit-parent\n";
        yield* fs.makeDirectory(`${legacy}/skills/setup-pstack`, { recursive: true });
        yield* fs.writeFileString(`${legacy}/skills/setup-pstack/SKILL.md`, setup);
        yield* fs.writeFileString(`${legacy}/.t3-pstack-hash`, "a".repeat(16));
        yield* fs.writeFileString(`${legacy}/helper-state`, "installed-for-legacy-server");
        yield* fs.writeFileString(`${directory}/models.md`, choices);
        yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          const catalog = yield* pack.catalog;
          assert.lengthOf(catalog!, 2);
          assert.equal(
            catalog![0]!.path,
            `${directory}/pack-v${PSTACK_LAYOUT_VERSION}/skills/architect/SKILL.md`,
          );
          const expansion = yield* pack.expandComposer(
            { text: "$pstack:architect", records: [], projectId: ProjectId.make("pack-test") },
            { createdBy: "user" },
          );
          assert.include(
            expansion.text,
            "- architect runners (panel, one child per seat): [1] inherit [2] inherit",
          );
          assert.equal(yield* fs.readFileString(`${legacy}/skills/setup-pstack/SKILL.md`), setup);
          assert.equal(yield* fs.readFileString(`${legacy}/.t3-pstack-hash`), "a".repeat(16));
          assert.equal(
            yield* fs.readFileString(`${legacy}/helper-state`),
            "installed-for-legacy-server",
          );
          assert.equal(yield* fs.readFileString(`${directory}/models.md`), choices);
          yield* fs.writeFileString(`${legacy}/.t3-pstack-hash`, "b".repeat(16));
          assert.deepEqual(yield* pack.catalog, catalog);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect(
    "materializing twice preserves writable helper state; changed content replaces the stable directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeFixture();
        const first = yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          yield* pack.catalog;
          const directory = `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
          yield* fs.writeFileString(`${directory}/helper-state`, "installed");
          yield* pack.catalog;
          assert.equal(yield* fs.readFileString(`${directory}/helper-state`), "installed");
          assert.equal(
            Number((yield* fs.stat(`${directory}/scripts/helper.sh`)).mode) & 0o111,
            0o111,
          );
          return directory;
        }).pipe(Effect.provide(fixture.layer));
        const second = yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          yield* pack.catalog;
          assert.equal(yield* fs.readFileString(`${first}/helper-state`), "installed");
          return `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
        }).pipe(Effect.provide(fixture.layer));
        assert.equal(first, second);
        yield* fs.makeDirectory(`${first}/docs/harness`, { recursive: true });
        yield* fs.writeFileString(`${first}/docs/harness/t3-code.md`, "Legacy adapter");
        fixture.plugin.files.set("scripts/helper.sh", "Changed helper");
        fixture.plugin.release("pstack-2");
        const changed = yield* Effect.gen(function* () {
          yield* (yield* PstackPack.PstackPack).catalog;
          return `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
        }).pipe(Effect.provide(fixture.layer));
        assert.equal(changed, first);
        assert.equal(changed, `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`);
        assert.equal(yield* fs.readFileString(`${changed}/scripts/helper.sh`), "Changed helper");
        assert.isFalse(yield* fs.exists(`${changed}/docs/harness/t3-code.md`));
      }),
  );
  it.effect("concurrent catalog reads materialize once", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const copying = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const readersStarted = yield* Deferred.make<void>();
      let copies = 0;
      let readers = 0;
      yield* Effect.gen(function* () {
        const pack = yield* PstackPack.PstackPack;
        const first = yield* pack.catalog.pipe(Effect.forkChild);
        yield* Deferred.await(copying);
        const rest = yield* Effect.forEach(
          Array.from({ length: 7 }),
          () =>
            Effect.gen(function* () {
              readers += 1;
              if (readers === 7) yield* Deferred.succeed(readersStarted, undefined);
              return yield* pack.catalog;
            }),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(readersStarted);
        yield* Deferred.succeed(release, undefined);
        const catalog = yield* Fiber.join(first);
        for (const result of yield* Fiber.join(rest)) assert.deepEqual(result, catalog);
        assert.lengthOf(catalog!, 2);
        assert.equal(copies, 1);
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            makeTempDirectory: Effect.fn("PstackPackTest.blockCopy")(function* (options) {
              copies += 1;
              yield* Deferred.succeed(copying, undefined);
              yield* Deferred.await(release);
              return yield* fs.makeTempDirectory(options);
            }),
          }),
        ),
      );
    }),
  );
  it.effect(
    "catalog uses native roles independently of setup Markdown; disabling hides catalog and expansion",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* pack.catalog;
          const directory = `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
          assert.deepEqual(yield* pack.catalog, [
            {
              name: "pstack:architect",
              description: "Design: a system.",
              path: `${directory}/skills/architect/SKILL.md`,
              scope: "t3",
              enabled: true,
              userInvocationOnly: true,
            },
            {
              name: "pstack:setup-pstack",
              description: "Configure roles.",
              path: `${directory}/skills/setup-pstack/SKILL.md`,
              scope: "t3",
              enabled: true,
            },
          ]);
          const input = {
            projectId: ProjectId.make("pack-test"),
            text: "$pstack:architect",
            records: [],
          };
          const expansion = (yield* pack.expandComposer(input, { createdBy: "user" })).text;
          assert.include(
            expansion!,
            "- architect runners (panel, one child per seat): [1] inherit [2] inherit",
          );
          assert.include(expansion!, "Fallback: architect runners seat 1");
          const unsupported = yield* pack.expandComposer(
            { ...input, supportsOrchestrationTools: false },
            { createdBy: "user" },
          );
          assert.include(unsupported.text, "this session does not expose T3 orchestration tools");
          assert.notInclude(unsupported.text, "<t3_pstack>");
          assert.equal(
            (yield* pack.expandComposer(
              { ...input, text: "$pstack:unknown" },
              { createdBy: "user" },
            )).text,
            "$pstack:unknown",
          );
          // T3 turns native pstack plugins off, so a plain mention must still find T3's pack.
          const mention = { ...input, text: "use pstack principles" };
          const located = (yield* pack.expandComposer(mention, { createdBy: "user" })).text;
          assert.include(located, `<pstack>: ${directory}`);
          assert.notInclude(located, "Resolved roles");
          assert.strictEqual(yield* pack.expandComposer(mention, { createdBy: "agent" }), mention);
          // Codex stores a goal's text as its objective.
          const goal = { ...input, text: "/goal use pstack principles" };
          assert.strictEqual(yield* pack.expandComposer(goal, { createdBy: "user" }), goal);
          yield* settings.updateSettings({ pstackEnabled: false });
          assert.equal(yield* pack.catalog, undefined);
          assert.strictEqual(yield* pack.expandComposer(input, { createdBy: "user" }), input);
          assert.strictEqual(yield* pack.expandComposer(mention, { createdBy: "user" }), mention);
        }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
      }),
  );
  it.effect("building the disabled service never touches a missing pack", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      fixture.plugin.failing = true;
      yield* Effect.gen(function* () {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          pstackEnabled: false,
        });
        yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          assert.equal(yield* pack.catalog, undefined);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(fixture.settingsLayer));
      assert.isFalse(yield* fs.exists(`${fixture.stateDir}/pstack`));
    }),
  );
  it.effect("an enabled catalog failure is nonfatal and can recover on the next read", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      fixture.plugin.failing = true;
      yield* Effect.gen(function* () {
        const pack = yield* PstackPack.PstackPack;
        assert.equal(yield* pack.catalog, undefined);
        fixture.plugin.failing = false;
        assert.lengthOf((yield* pack.catalog)!, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("project-disabled instances fall back and other projects retain their targets", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("restricted");
      const fixture = yield* makeFixture([claudeProvider]);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${fixture.stateDir}/pstack`, { recursive: true });
      yield* fs.writeFileString(
        `${fixture.stateDir}/pstack/models.md`,
        "architect runners: claudeAgent/claude-opus-5-5 effort=xhigh fastMode=false",
      );
      yield* Effect.gen(function* () {
        const pack = yield* PstackPack.PstackPack;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [claudeProvider.instanceId]: { enabled: false } } },
          },
        });
        const restricted = (yield* pack.expandComposer(
          { text: "$pstack:architect", records: [], projectId },
          { createdBy: "user" },
        )).text;
        assert.include(restricted!, "Fallback: architect runners seat 1");
        const allowed = (yield* pack.expandComposer(
          { text: "$pstack:architect", records: [], projectId: ProjectId.make("allowed") },
          { createdBy: "user" },
        )).text;
        assert.notInclude(allowed!, "Fallback:");
      }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
    }),
  );
  it.effect("rewrites role seats saved against a retired pool or route instance, once", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture([claudeProvider]);
      const fs = yield* FileSystem.FileSystem;
      const modelsPath = `${fixture.stateDir}/pstack/models.md`;
      yield* fs.makeDirectory(`${fixture.stateDir}/pstack`, { recursive: true });
      yield* fs.writeFileString(
        modelsPath,
        [
          "architect runners: inference_claudeAgent_1ce3f6740fb26811/claude-opus-5-5 effort=high",
          "bug-fix: pool_codex/gpt-6",
          "review: inference_codex_host/gpt-6",
        ].join("\n"),
      );
      const expansion = yield* Effect.gen(function* () {
        return yield* (yield* PstackPack.PstackPack).expandComposer(
          { text: "$pstack:architect", records: [], projectId: ProjectId.make("pack-test") },
          { createdBy: "user" },
        );
      }).pipe(Effect.provide(fixture.layer));
      assert.include(
        expansion.text,
        '- architect runners: [1] {"providerInstanceId":"claudeAgent"',
      );
      assert.equal(
        yield* fs.readFileString(modelsPath),
        [
          "architect runners: claudeAgent/claude-opus-5-5 effort=high",
          "bug-fix: codex/gpt-6",
          "review: inference_codex_host/gpt-6",
        ].join("\n"),
      );
    }),
  );
  it.effect.each(["disabled", "available"] as const)(
    "an explicit provider seat honors availability when %s",
    (scenario) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("pack-test");
        const route = ProviderInstanceId.make("claudeAgent_work");
        const fixture = yield* makeFixture(
          [
            claudeProvider,
            {
              ...claudeProvider,
              instanceId: route,
            },
          ],
          ServerSettings.layerTest({
            pstackEnabled: true,
            providerInstances: {
              [route]: {
                driver: claudeProvider.driver,
                enabled: true,
                config: { setupMode: "existing" },
              },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [route]: { enabled: scenario !== "disabled" } } },
            },
          }),
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${fixture.stateDir}/pstack`, { recursive: true });
        yield* fs.writeFileString(
          `${fixture.stateDir}/pstack/models.md`,
          `architect runners: ${route}/claude-opus-5-5`,
        );
        const expansion = yield* Effect.gen(function* () {
          return yield* (yield* PstackPack.PstackPack).expandComposer(
            { text: "$pstack:architect", records: [], projectId },
            { createdBy: "user" },
          );
        }).pipe(Effect.provide(fixture.layer));
        if (scenario === "available") {
          assert.include(
            expansion.text,
            `- architect runners: [1] {"providerInstanceId":"${route}"`,
          );
          assert.notInclude(expansion.text, "Fallback:");
        } else {
          assert.include(expansion.text, "- architect runners: [1] inherit");
          assert.include(expansion.text, "Provider instance is disabled.");
        }
      }),
  );
  it.effect("concurrent materializers tolerate a losing rename and keep the stable pack", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const secondReady = yield* Deferred.make<void>();
      const firstPublished = yield* Deferred.make<void>();
      const packDir = `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
      let publishers = 0;
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        rename: Effect.fn("PstackPackTest.racingRename")(function* (from, to) {
          if (from.includes(".pack-tmp-") && to === packDir) {
            publishers += 1;
            if (publishers === 1) {
              yield* Deferred.await(secondReady);
              yield* fs.rename(from, to);
              yield* Deferred.succeed(firstPublished, undefined);
              return;
            }
            yield* Deferred.succeed(secondReady, undefined);
            yield* Deferred.await(firstPublished);
          }
          yield* fs.rename(from, to);
        }),
      });
      const read = Effect.gen(function* () {
        return yield* (yield* PstackPack.PstackPack).catalog;
      });
      const results = yield* Effect.all(
        [
          read.pipe(Effect.provide(Layer.fresh(fixture.layer))),
          read.pipe(Effect.provide(Layer.fresh(fixture.layer))),
        ],
        { concurrency: 2 },
      ).pipe(Effect.provideService(FileSystem.FileSystem, racingFs));
      assert.equal(publishers, 2);
      assert.deepEqual(results[0], results[1]);
      assert.lengthOf(results[0]!, 2);
      assert.equal(yield* fs.readFileString(`${packDir}/.t3-pstack-hash`), fixture.plugin.hash());
      assert.deepEqual(yield* fs.readDirectory(`${fixture.stateDir}/pstack`), [
        `pack-v${PSTACK_LAYOUT_VERSION}`,
      ]);
    }),
  );
  it.effect("cleans crash leftovers while preserving live materializers and legacy paths", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const directory = `${fixture.stateDir}/pstack`;
      const live = `.pack-tmp-${process.pid}-active`;
      const keep = [live, "pack-legacy-hash", ".pack-tmp-unknown"];
      for (const name of [...keep, ".pack-tmp-0-crashed", ".pack-trash-0-crashed"])
        yield* fs.makeDirectory(`${directory}/${name}`, { recursive: true });
      yield* Effect.gen(function* () {
        assert.lengthOf((yield* (yield* PstackPack.PstackPack).catalog)!, 2);
      }).pipe(Effect.provide(fixture.layer));
      assert.deepEqual(
        (yield* fs.readDirectory(directory)).sort(),
        [...keep, `pack-v${PSTACK_LAYOUT_VERSION}`].sort(),
      );
    }),
  );
  it.effect("pruning failure does not hide a usable catalog", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const directory = `${fixture.stateDir}/pstack`;
      yield* Effect.gen(function* () {
        assert.lengthOf((yield* (yield* PstackPack.PstackPack).catalog)!, 2);
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            readDirectory: (target) =>
              target === directory
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readDirectory",
                      pathOrDescriptor: target,
                    }),
                  )
                : fs.readDirectory(target),
          }),
        ),
      );
    }),
  );
  it.effect.each(["retire", "publish"] as const)(
    "a failed update restores the previous pack on disk, then retries (%s)",
    (failure) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const fs = yield* FileSystem.FileSystem;
        const read = Effect.gen(function* () {
          return yield* (yield* PstackPack.PstackPack).catalog;
        });
        assert.lengthOf((yield* read.pipe(Effect.provide(fixture.layer)))!, 2);
        const packDir = `${fixture.stateDir}/pstack/pack-v${PSTACK_LAYOUT_VERSION}`;
        const oldStamp = yield* fs.readFileString(`${packDir}/.t3-pstack-hash`);
        fixture.plugin.files.set("scripts/helper.sh", "Next version");
        fixture.plugin.release("pstack-2");
        let blocked = true;
        const result = yield* Effect.gen(function* () {
          const pack = yield* PstackPack.PstackPack;
          assert.isUndefined(yield* pack.catalog);
          assert.equal(yield* fs.readFileString(`${packDir}/.t3-pstack-hash`), oldStamp);
          assert.equal(
            yield* fs.readFileString(`${packDir}/scripts/helper.sh`),
            "#!/bin/sh\nexit 0\n",
          );
          blocked = false;
          const fresh = yield* pack.catalog;
          assert.lengthOf(fresh!, 2);
          return fresh;
        }).pipe(
          Effect.provide(Layer.fresh(fixture.layer)),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              rename: (from, to) =>
                blocked &&
                (failure === "retire"
                  ? from === packDir
                  : from.includes(".pack-tmp-") && to === packDir)
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: to,
                      }),
                    )
                  : fs.rename(from, to),
            }),
          ),
        );
        assert.lengthOf(result!, 2);
        assert.equal(yield* fs.readFileString(`${packDir}/.t3-pstack-hash`), fixture.plugin.hash());
        assert.equal(yield* fs.readFileString(`${packDir}/scripts/helper.sh`), "Next version");
        assert.deepEqual(yield* fs.readDirectory(`${fixture.stateDir}/pstack`), [
          `pack-v${PSTACK_LAYOUT_VERSION}`,
        ]);
      }),
  );
});
