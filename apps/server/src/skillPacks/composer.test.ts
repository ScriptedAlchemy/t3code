import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type SkillContextRecord } from "@t3tools/contracts/composerContext";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as ServerSettings from "../serverSettings.ts";
import { planClaudeSkillDispatch } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import * as SkillPacks from "./SkillPacks.ts";
import { claudeProvider, makeFixture } from "./SkillPacks.testkit.ts";

const expandSkillPackComposer = Effect.fn("SkillPackComposerTest.expand")(function* (
  input: Parameters<SkillPacks.SkillPacks["Service"]["expandComposer"]>[0],
  message: Parameters<SkillPacks.SkillPacks["Service"]["expandComposer"]>[1],
) {
  const pack = yield* SkillPacks.SkillPacks;
  return yield* pack.expandComposer(input, message);
});

it.layer(NodeServices.layer)("pstack composer", (it) => {
  it.effect("only locates a pack named in prose beside paths, URLs and hyphenated names", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const input = {
        projectId: ProjectId.make("composer-test"),
        text: "Compare /tmp/pstack/notes and pstack-kit with https://example.org/?q=pstack",
        records: [],
      };
      yield* Effect.gen(function* () {
        const message = { createdBy: "user" } as const;
        assert.strictEqual(yield* expandSkillPackComposer(input, message), input);
        const named = { ...input, text: `Use (PStack), please. ${input.text}` };
        assert.include((yield* expandSkillPackComposer(named, message)).text, "<t3_pstack>");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect(
    "consumes pstack records before native projection while leaving native skills intact",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const pstack: SkillContextRecord = {
          version: 1,
          kind: "skill",
          contextId: ComposerContextId.make("pstack"),
          label: "architect",
          name: "pstack:architect",
        };
        const native: SkillContextRecord = {
          ...pstack,
          contextId: ComposerContextId.make("native"),
          label: "review",
          name: "native:review",
        };
        const result = yield* expandSkillPackComposer(
          {
            projectId: ProjectId.make("composer-test"),
            text: `${formatComposerContextReference(pstack)} plan ${formatComposerContextReference(native)}`,
            records: [pstack, native],
          },
          { createdBy: "user" },
        ).pipe(Effect.provide(fixture.layer));
        assert.deepEqual(result.records, [native]);
        const text = projectComposerContextForProvider(result);
        assert.include(text, "<t3_pstack>");
        assert.notInclude(text, "$pstack:architect");
        assert.include(text, "native:review");
        assert.equal(
          planClaudeSkillDispatch(
            text,
            new Map([["pstack:architect", { path: "/native/pstack" }]]),
          ),
          undefined,
        );
      }),
  );
  it.effect.each(["$pstack:architect", "/pstack:architect", "pstack:architect"])(
    "consumes leading %s and explains how to enable a disabled plugin",
    (token) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const input = {
          projectId: ProjectId.make("composer-test"),
          text: `${token} build this`,
          records: [],
        };
        yield* Effect.gen(function* () {
          const expanded = yield* expandSkillPackComposer(input, { createdBy: "user" });
          assert.isTrue(expanded.text.startsWith("pstack:architect build this\n\n<t3_pstack>"));
          const plain = {
            projectId: ProjectId.make("composer-test"),
            text: "plain text",
            records: [],
          };
          assert.strictEqual(yield* expandSkillPackComposer(plain, { createdBy: "user" }), plain);
          fixture.plugin.disable();
          const disabled = yield* expandSkillPackComposer(input, { createdBy: "user" });
          assert.include(disabled.text, "Enable pstack in Settings → Plugins");
          assert.notInclude(disabled.text, "<t3_pstack>");
          assert.strictEqual(disabled.records, input.records);
        }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.settingsLayer)));
      }),
  );
  it.effect.each(["Please $pstack:architect", "pstack:architect", "  /pstack:architect"])(
    "rewrites inline composer mentions, expands several skills once, and leaves unknown names alone",
    (leading) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const input = {
          projectId: ProjectId.make("composer-test"),
          text: `${leading} design this, then $pstack:setup-pstack configure it. $pstack:architect again $pstack:missing`,
          records: [],
        };
        const result = yield* expandSkillPackComposer(input, { createdBy: "user" }).pipe(
          Effect.provide(fixture.layer),
        );
        assert.isTrue(
          result.text.startsWith(
            `${leading.replace(/[$/]/, "")} design this, then pstack:setup-pstack configure it. pstack:architect again $pstack:missing`,
          ),
        );
        assert.include(result.text, "pstack skill: architect, setup-pstack");
        assert.equal(
          planClaudeSkillDispatch(
            result.text,
            new Map([
              ["pstack:architect", { path: "/native/architect" }],
              ["pstack:setup-pstack", { path: "/native/setup" }],
            ]),
          ),
          undefined,
        );
      }),
  );
  it.effect("pack failure preserves the original composer input with an unavailable note", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const record: SkillContextRecord = {
        version: 1,
        kind: "skill",
        contextId: ComposerContextId.make("failure"),
        name: "pstack:architect",
        label: "architect",
      };
      const input = {
        projectId: ProjectId.make("composer-test"),
        text: `/pstack:architect use ${formatComposerContextReference(record)}`,
        records: [record],
      };
      fixture.plugin.failing = true;
      const result = yield* expandSkillPackComposer(input, { createdBy: "user" }).pipe(
        Effect.provide(fixture.layer),
      );
      assert.isTrue(result.text.startsWith(`${input.text}\n\npstack is unavailable: `));
      assert.notInclude(result.text, "<t3_pstack>");
      assert.deepEqual(result.records, input.records);
    }),
  );
  it.effect("leaves a harness's own pstack skill alone while the plugin is not running", () =>
    Effect.gen(function* () {
      const skill = { name: "pstack:architect", path: "/native/SKILL.md", enabled: true };
      const fixture = yield* makeFixture([{ ...claudeProvider, skills: [skill] }]);
      fixture.plugin.entry = { ...fixture.plugin.entry!, available: false };
      const input = {
        projectId: ProjectId.make("composer-test"),
        parentModelSelection: { instanceId: claudeProvider.instanceId, model: "claude-opus-5-5" },
        text: "$pstack:architect build",
        records: [],
      };
      const result = yield* expandSkillPackComposer(input, { createdBy: "user" }).pipe(
        Effect.provide(fixture.layer),
      );
      assert.strictEqual(result, input);
    }),
  );
  it.effect("settings failures preserve the original input with an unavailable note", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture(
        [],
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.fail(
            new ServerSettingsError({
              operation: "read-file",
              settingsPath: "/fixture/settings.json",
            }),
          ),
        }),
      );
      const input = {
        projectId: ProjectId.make("composer-test"),
        text: "$pstack:architect build",
        records: [],
      };
      const result = yield* expandSkillPackComposer(input, { createdBy: "user" }).pipe(
        Effect.provide(fixture.layer),
      );
      assert.isTrue(result.text.startsWith(`${input.text}\n\npstack is unavailable: `));
      assert.notInclude(result.text, "<t3_pstack>");
    }),
  );
  it.effect("task notifications and orchestrator messages containing pstack are identity", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const input = {
        projectId: ProjectId.make("composer-test"),
        text: "Task result: $pstack:architect was used",
        records: [],
      };
      yield* Effect.gen(function* () {
        assert.strictEqual(yield* expandSkillPackComposer(input, { createdBy: "agent" }), input);
        assert.strictEqual(yield* expandSkillPackComposer(input, { createdBy: "system" }), input);
        assert.strictEqual(
          yield* expandSkillPackComposer(input, {
            createdBy: "user",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: "Task finished",
            },
          }),
          input,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});
