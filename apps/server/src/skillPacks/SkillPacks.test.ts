import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SkillPacks from "./SkillPacks.ts";
import { SKILL_PACK_LAYOUT_VERSION } from "@t3tools/plugin-api/feature-skill-pack";
import * as ServerSettings from "../serverSettings.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { claudeProvider, makeFixture } from "./SkillPacks.testkit.ts";

it.layer(NodeServices.layer)("SkillPacks", (it) => {
  it.effect("never serves a pack an earlier version left on disk, and installing replaces it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const packDir = `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
      const input = {
        text: "$pstack:architect",
        records: [],
        projectId: ProjectId.make("pack-test"),
      };
      // The same bytes and release, under the stamp names earlier T3 versions used.
      for (const [name, text] of fixture.plugin.files) {
        yield* fs.makeDirectory(`${packDir}/${name}`.replace(/\/[^/]+$/, ""), { recursive: true });
        yield* fs.writeFileString(`${packDir}/${name}`, text);
      }
      const installed = fixture.plugin.entry!;
      const marker = `${installed.pluginId} ${installed.releaseId}`;
      yield* fs.writeFileString(`${packDir}/.t3-pstack-hash`, fixture.plugin.hash());
      yield* fs.writeFileString(`${packDir}/.t3-pstack-provider`, marker);
      const { generation: _generation, ...stopped } = { ...installed, available: false };
      const startup = { phase: "load", canRetry: false } as const;
      const { skillPack: _skillPack, ...oldRelease } = installed;
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        for (const [entry, advice] of [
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
        // Without a declared pack, T3 cannot tell the name from any other text.
        for (const entry of [undefined, oldRelease]) {
          fixture.plugin.entry = entry;
          assert.isUndefined(yield* pack.catalog);
          assert.strictEqual(yield* pack.expandComposer(input, { createdBy: "user" }), input);
        }
        fixture.plugin.entry = installed;
        assert.lengthOf((yield* pack.catalog)!, 2);
        assert.include(
          (yield* pack.expandComposer(input, { createdBy: "user" })).text,
          "- architect runners: t3/pstack/architect-runners (panel, 2 seats)",
        );
      }).pipe(Effect.provide(fixture.layer));
      assert.equal(yield* fs.readFileString(`${packDir}/.t3-skill-pack-provider`), marker);
      assert.deepEqual((yield* fs.readDirectory(packDir)).sort(), [
        ".t3-skill-pack-hash",
        ".t3-skill-pack-provider",
        "scripts",
        "skills",
      ]);
    }),
  );

  it.effect("serves packs together and updates the first available owner of a prefix", () =>
    Effect.gen(function* () {
      const resolving = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let pause = false;
      const fixture = yield* makeFixture(
        [],
        ServerSettings.layerTest(),
        Effect.gen(function* () {
          if (!pause) return;
          yield* Deferred.succeed(resolving, undefined);
          yield* Deferred.await(resume);
        }),
      );
      const fs = yield* FileSystem.FileSystem;
      const pstack = fixture.plugin.entry!;
      const operations = [
        { localId: "review-pack", version: "2", scope: "project", access: "read" },
      ] as const;
      const skillPack = { prefix: "review", operationId: "review-pack" };
      const review = {
        ...pstack,
        pluginId: "test/review",
        releaseId: "review-1",
        operations,
        skillPack,
      };
      const duplicate = { ...review, pluginId: "test/duplicate", releaseId: "duplicate-1" };
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        const updates = yield* Queue.unbounded<Effect.Success<typeof pack.catalog>>();
        yield* pack.catalogUpdates.pipe(
          Stream.runForEach((catalog) => Queue.offer(updates, catalog)),
          Effect.forkChild,
        );
        assert.lengthOf((yield* Queue.take(updates))!, 2);
        yield* SubscriptionRef.set(fixture.plugin.additional, [review, duplicate]);
        const combined = (yield* Queue.take(updates))!;
        assert.deepEqual(
          combined.map(({ name }) => name),
          ["pstack:architect", "pstack:setup-pstack", "review:architect", "review:setup-pstack"],
        );
        const reviewDir = `${fixture.stateDir}/plugin-skill-packs/review/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
        assert.equal(
          yield* fs.readFileString(`${reviewDir}/.t3-skill-pack-provider`),
          "test/review review-1",
        );
        const calls = fixture.plugin.calls.filter(({ pluginId }) => pluginId === "test/review");
        assert.isAtLeast(calls.length, 2);
        assert.isTrue(
          calls.every(
            ({ operationId, operationVersion }) =>
              operationId === "review-pack" && operationVersion === "2",
          ),
        );
        assert.isFalse(fixture.plugin.calls.some(({ pluginId }) => pluginId === "test/duplicate"));
        const input = {
          text: "/review:architect then $pstack:architect",
          records: [],
          projectId: ProjectId.make("pack-test"),
        };
        const combinedPrompt = (yield* pack.expandComposer(input, { createdBy: "user" })).text;
        assert.include(combinedPrompt, "review:architect then pstack:architect\n\n<t3_review>");
        assert.include(
          combinedPrompt,
          "- architect runners: test/review/architect-runners (panel, 2 seats)",
        );
        assert.include(
          combinedPrompt,
          "- architect runners: t3/pstack/architect-runners (panel, 2 seats)",
        );
        const named = { ...input, text: "/review:architect with pstack principles" };
        const both = (yield* pack.expandComposer(named, { createdBy: "user" })).text;
        assert.include(both, "review skill: architect");
        assert.include(both, "T3 Code's pstack plugin supplies pstack.");
        const plain = { ...input, text: "Use Review principles" };
        const located = (yield* pack.expandComposer(plain, { createdBy: "user" })).text;
        assert.include(located, `<review>: ${reviewDir}`);
        assert.notInclude(located, "<t3_pstack>");
        pause = true;
        const pending = yield* pack
          .expandComposer(input, { createdBy: "user" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(resolving);
        fixture.plugin.disable();
        yield* SubscriptionRef.set(fixture.plugin.additional, [duplicate]);
        const changed = yield* Queue.take(updates);
        assert.deepEqual(
          changed?.map(({ name }) => name),
          ["review:architect", "review:setup-pstack"],
        );
        assert.equal(
          yield* fs.readFileString(`${reviewDir}/.t3-skill-pack-provider`),
          "test/duplicate duplicate-1",
        );
        yield* Deferred.succeed(resume, undefined);
        const stale = yield* Fiber.join(pending);
        assert.include(stale.text, input.text);
        assert.include(stale.text, "review is unavailable");
        assert.notInclude(stale.text, reviewDir);
        assert.notInclude(stale.text, "test/review/architect-runners");
        const fresh = yield* pack.expandComposer(input, { createdBy: "user" });
        assert.include(fresh.text, "test/duplicate/architect-runners");
      }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
    }),
  );
  it.effect("leaves other packs in the directory alone while publishing the native layout", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const directory = `${fixture.stateDir}/pstack`;
      const legacy = `${directory}/pack`;
      const setup = "### 5. Write models\n```\narchitect runners: inherit-parent\n```\n";
      yield* fs.makeDirectory(`${legacy}/skills/setup-pstack`, { recursive: true });
      yield* fs.writeFileString(`${legacy}/skills/setup-pstack/SKILL.md`, setup);
      yield* fs.writeFileString(`${legacy}/.t3-pstack-hash`, "a".repeat(16));
      yield* fs.writeFileString(`${legacy}/helper-state`, "installed-for-legacy-server");
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        const catalog = yield* pack.catalog;
        assert.lengthOf(catalog!, 2);
        assert.equal(
          catalog![0]!.path,
          `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}/skills/architect/SKILL.md`,
        );
        const expansion = yield* pack.expandComposer(
          { text: "$pstack:architect", records: [], projectId: ProjectId.make("pack-test") },
          { createdBy: "user" },
        );
        assert.include(
          expansion.text,
          "- architect runners: t3/pstack/architect-runners (panel, 2 seats)",
        );
        assert.equal(yield* fs.readFileString(`${legacy}/skills/setup-pstack/SKILL.md`), setup);
        assert.equal(yield* fs.readFileString(`${legacy}/.t3-pstack-hash`), "a".repeat(16));
        assert.equal(
          yield* fs.readFileString(`${legacy}/helper-state`),
          "installed-for-legacy-server",
        );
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
          const pack = yield* SkillPacks.SkillPacks;
          yield* pack.catalog;
          const directory = `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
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
          const pack = yield* SkillPacks.SkillPacks;
          yield* pack.catalog;
          assert.equal(yield* fs.readFileString(`${first}/helper-state`), "installed");
          return `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
        }).pipe(Effect.provide(fixture.layer));
        assert.equal(first, second);
        yield* fs.makeDirectory(`${first}/docs/harness`, { recursive: true });
        yield* fs.writeFileString(`${first}/docs/harness/t3-code.md`, "Legacy adapter");
        fixture.plugin.files.set("scripts/helper.sh", "Changed helper");
        fixture.plugin.release("pstack-2");
        const changed = yield* Effect.gen(function* () {
          yield* (yield* SkillPacks.SkillPacks).catalog;
          return `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
        }).pipe(Effect.provide(fixture.layer));
        assert.equal(changed, first);
        assert.equal(
          changed,
          `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`,
        );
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
        const pack = yield* SkillPacks.SkillPacks;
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
            makeTempDirectory: Effect.fn("SkillPacksTest.blockCopy")(function* (options) {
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
    "catalog uses native roles independently of setup Markdown; disabling withdraws skills",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        fixture.plugin.files.set(
          "skills/setup-pstack/SKILL.md",
          "---\ndescription: Configure roles.\nuser-invocable: false\n---\nConfigure model roles.",
        );
        yield* Effect.gen(function* () {
          const pack = yield* SkillPacks.SkillPacks;
          yield* pack.catalog;
          const directory = `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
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
              userInvocable: false,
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
            "- architect runners: t3/pstack/architect-runners (panel, 2 seats)",
          );
          assert.include(expansion!, "Seat 1 (claude-opus-5-5) is unavailable");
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
          const hidden = { ...input, text: "$pstack:setup-pstack" };
          assert.equal(
            (yield* pack.expandComposer(hidden, { createdBy: "user" })).text,
            hidden.text,
          );
          // T3 turns native pstack plugins off, so a plain mention must still find T3's pack.
          const mention = { ...input, text: "use pstack principles" };
          const located = (yield* pack.expandComposer(mention, { createdBy: "user" })).text;
          assert.include(located, `<pstack>: ${directory}`);
          assert.notInclude(located, "target.role");
          assert.strictEqual(yield* pack.expandComposer(mention, { createdBy: "agent" }), mention);
          // Codex stores a goal's text as its objective.
          const goal = { ...input, text: "/goal use pstack principles" };
          assert.strictEqual(yield* pack.expandComposer(goal, { createdBy: "user" }), goal);
          fixture.plugin.disable();
          assert.equal(yield* pack.catalog, undefined);
          assert.include(
            (yield* pack.expandComposer(input, { createdBy: "user" })).text,
            "Enable pstack in Settings → Plugins",
          );
          assert.strictEqual(yield* pack.expandComposer(mention, { createdBy: "user" }), mention);
        }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
      }),
  );
  it.effect("building the disabled service never touches a missing pack", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      fixture.plugin.disable();
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        assert.equal(yield* pack.catalog, undefined);
      }).pipe(Effect.provide(fixture.layer));
      assert.isEmpty(fixture.plugin.calls);
      assert.isFalse(yield* fs.exists(`${fixture.stateDir}/plugin-skill-packs`));
    }),
  );
  it.effect("an enabled catalog failure is nonfatal and can recover on the next read", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      fixture.plugin.failing = true;
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        assert.equal(yield* pack.catalog, undefined);
        fixture.plugin.failing = false;
        assert.lengthOf((yield* pack.catalog)!, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("project-disabled instances fall back and other projects retain their targets", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("restricted");
      const fixture = yield* makeFixture(
        [claudeProvider],
        ServerSettings.layerTest({
          pluginModelRoles: {
            "t3/pstack/architect-runners": [
              {
                kind: "model",
                selection: { instanceId: claudeProvider.instanceId, model: "claude-opus-5-5" },
              },
            ],
          },
        }),
      );
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [claudeProvider.instanceId]: { enabled: false } } },
          },
        });
        const restricted = (yield* pack.expandComposer(
          { text: "$pstack:architect", records: [], projectId },
          { createdBy: "user" },
        )).text;
        assert.include(
          restricted!,
          "Seat 1 (claudeAgent/claude-opus-5-5) is unavailable: Its provider is turned off.",
        );
        const allowed = (yield* pack.expandComposer(
          { text: "$pstack:architect", records: [], projectId: ProjectId.make("allowed") },
          { createdBy: "user" },
        )).text;
        assert.notInclude(allowed!, "is unavailable");
      }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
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
            // Offering the same model here would let T3 use it instead.
            { ...claudeProvider, enabled: scenario !== "disabled" },
            {
              ...claudeProvider,
              instanceId: route,
            },
          ],
          ServerSettings.layerTest({
            pluginModelRoles: {
              "t3/pstack/architect-runners": [
                { kind: "model", selection: { instanceId: route, model: "claude-opus-5-5" } },
              ],
            },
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
        const expansion = yield* Effect.gen(function* () {
          return yield* (yield* SkillPacks.SkillPacks).expandComposer(
            { text: "$pstack:architect", records: [], projectId },
            { createdBy: "user" },
          );
        }).pipe(Effect.provide(fixture.layer));
        assert.include(
          expansion.text,
          "- architect runners: t3/pstack/architect-runners (panel, 1 seat)",
        );
        if (scenario === "available") {
          assert.notInclude(expansion.text, "is unavailable");
        } else {
          assert.include(
            expansion.text,
            `Seat 1 (${route}/claude-opus-5-5) is unavailable: Its provider is turned off.`,
          );
        }
      }),
  );
  it.effect("concurrent materializers tolerate a losing rename and keep the stable pack", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const secondReady = yield* Deferred.make<void>();
      const firstPublished = yield* Deferred.make<void>();
      const packDir = `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
      let publishers = 0;
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        rename: Effect.fn("SkillPacksTest.racingRename")(function* (from, to) {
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
        return yield* (yield* SkillPacks.SkillPacks).catalog;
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
      assert.equal(
        yield* fs.readFileString(`${packDir}/.t3-skill-pack-hash`),
        fixture.plugin.hash(),
      );
      assert.deepEqual(yield* fs.readDirectory(`${fixture.stateDir}/plugin-skill-packs/pstack`), [
        `pack-v${SKILL_PACK_LAYOUT_VERSION}`,
      ]);
    }),
  );
  it.effect("cleans crash leftovers while preserving live materializers and legacy paths", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const directory = `${fixture.stateDir}/plugin-skill-packs/pstack`;
      const live = `.pack-tmp-${process.pid}-active`;
      const keep = [live, "pack-legacy-hash", ".pack-tmp-unknown"];
      for (const name of [...keep, ".pack-tmp-0-crashed", ".pack-trash-0-crashed"])
        yield* fs.makeDirectory(`${directory}/${name}`, { recursive: true });
      yield* Effect.gen(function* () {
        assert.lengthOf((yield* (yield* SkillPacks.SkillPacks).catalog)!, 2);
      }).pipe(Effect.provide(fixture.layer));
      assert.deepEqual(
        (yield* fs.readDirectory(directory)).sort(),
        [...keep, `pack-v${SKILL_PACK_LAYOUT_VERSION}`].sort(),
      );
    }),
  );
  it.effect("pruning failure does not hide a usable catalog", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      const directory = `${fixture.stateDir}/plugin-skill-packs/pstack`;
      yield* Effect.gen(function* () {
        assert.lengthOf((yield* (yield* SkillPacks.SkillPacks).catalog)!, 2);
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
          return yield* (yield* SkillPacks.SkillPacks).catalog;
        });
        assert.lengthOf((yield* read.pipe(Effect.provide(fixture.layer)))!, 2);
        const packDir = `${fixture.stateDir}/plugin-skill-packs/pstack/pack-v${SKILL_PACK_LAYOUT_VERSION}`;
        const oldStamp = yield* fs.readFileString(`${packDir}/.t3-skill-pack-hash`);
        fixture.plugin.files.set("scripts/helper.sh", "Next version");
        fixture.plugin.release("pstack-2");
        let blocked = true;
        const result = yield* Effect.gen(function* () {
          const pack = yield* SkillPacks.SkillPacks;
          assert.isUndefined(yield* pack.catalog);
          assert.equal(yield* fs.readFileString(`${packDir}/.t3-skill-pack-hash`), oldStamp);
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
        assert.equal(
          yield* fs.readFileString(`${packDir}/.t3-skill-pack-hash`),
          fixture.plugin.hash(),
        );
        assert.equal(yield* fs.readFileString(`${packDir}/scripts/helper.sh`), "Next version");
        assert.deepEqual(yield* fs.readDirectory(`${fixture.stateDir}/plugin-skill-packs/pstack`), [
          `pack-v${SKILL_PACK_LAYOUT_VERSION}`,
        ]);
      }),
  );
});
