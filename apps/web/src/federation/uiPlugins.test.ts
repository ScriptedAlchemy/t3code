import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  FeatureServices,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import type { ComposerDraftHistory, ComposerIntent } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { it as effectIt } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, rs } from "@rstest/core";

import { draftHistory } from "../composerDraftHistory";
import type { DraftVersionStorage } from "@t3tools/plugin-saved-drafts/src/versions.ts";
import { isSentMessage } from "../composerDraftVersions";
import { createMemoryStorage } from "../lib/storage";
import { pluginCommandForKeyDown } from "./uiCommands";
import { getUiComposition, getWebServiceContainer } from "./uiComposition";
import { initializeFederatedUiPlugins } from "./uiPlugins";

const release: UiPluginRelease = {
  format: 1,
  pluginId: "example/draft",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [
    { localId: "action", kind: "toolbar", order: 0 },
    { localId: "validate", kind: "composer.intent.validate", order: 0, required: true },
  ],
  artifacts: { web: { entry: "/federation/draft/mf-manifest.json", expose: "./ui" } },
};
const selection = (selected = release) => ({
  format: 1 as const,
  plugins: [{ enabled: true, release: selected }],
});
const moduleFor = (selected = release, activate?: () => void, message?: string) => ({
  uiPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web",
    contributions: [
      { localId: "action", kind: "toolbar", Component: () => null },
      {
        localId: "validate",
        kind: "composer.intent.validate",
        validate: () => (message ? { decision: "reject", message } : { decision: "allow" }),
      },
    ],
    ...(activate ? { activate } : {}),
  },
});
const intent: ComposerIntent = {
  submissionTarget: "provider-turn",
  snapshot: {
    environmentId: "env",
    projectId: "project-a",
    threadId: "thread",
    draftKey: "env/thread",
    revision: 0,
    text: "Draft",
    attachmentCount: 1,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
    interactionMode: "default",
    modelSelection: null,
    availableModels: [],
  },
};

describe("UI release startup", () => {
  it("keeps concurrent edits across draft provider activation and disposal", async () => {
    const storage = createMemoryStorage() as DraftVersionStorage;
    const selected: UiPluginRelease = {
      ...release,
      contributions: [{ kind: "composer.drafts", localId: "history", order: 0 }],
    };
    const ready = Promise.withResolvers<void>();
    const unused = () => {
      throw new Error("unexpected operation");
    };
    const remote = {
      beginSend: unused,
      sendingEnds: unused,
      recoverSend: unused,
      rewindCards: unused,
      rewindActions: unused,
      inStore: unused,
      importDrafts: unused,
      markDraftsErased: unused,
      readErasedMarks: unused,
      visibleDraftVersions: unused,
      nextStep: unused,
      versionToOffer: unused,
      removeDraftVersion: unused,
      readDraftVersions: unused,
      saveDraftVersion: (target, _validate, input) => {
        const version = { ...input, id: "remote", savedAt: 2, startedAt: 2, replaces: [] };
        target.setItem("t3code:composer-draft:v1:remote", JSON.stringify(version));
        return version;
      },
    } satisfies ComposerDraftHistory;
    const bundled = draftHistory();
    const loading = initializeFederatedUiPlugins(selection(selected), async () => {
      await ready.promise;
      return {
        uiPlugin: {
          ...moduleFor(selected).uiPlugin,
          contributions: [{ localId: "history", kind: "composer.drafts", history: remote }],
        },
      };
    });
    draftHistory().saveDraftVersion(storage, isSentMessage, {
      draftKey: "thread",
      content: "before activation",
      after: [],
    });
    ready.resolve();
    const loaded = await loading;
    try {
      expect(
        draftHistory().saveDraftVersion(storage, isSentMessage, {
          draftKey: "thread",
          content: "other tab",
          after: [],
        }).id,
      ).toBe("remote");
    } finally {
      loaded.dispose();
    }
    expect(draftHistory()).toBe(bundled);
    expect(
      draftHistory()
        .readDraftVersions(storage, isSentMessage)
        .map((version) => version.content)
        .sort(),
    ).toEqual(["before activation", "other tab"]);
  });

  it("refuses feature-only contribution kinds before evaluating a UI-only remote", async () => {
    const loader = rs.fn(async () => moduleFor());
    await expect(
      initializeFederatedUiPlugins(
        selection({
          ...release,
          contributions: [
            {
              kind: "view.contribution",
              surface: "file.preview",
              localId: "view",
              order: 0,
            } as unknown as UiPluginRelease["contributions"][number],
          ],
        }),
        loader,
      ),
    ).rejects.toThrow();
    expect(loader).not.toHaveBeenCalled();
  });

  it.each([
    "http://plugins.example.test/draft/mf-manifest.json",
    "http://192.168.1.20:3111/draft/mf-manifest.json",
  ])("refuses a UI plugin served over plain HTTP from a non-loopback host at %s", async (entry) => {
    rs.stubGlobal("window", { location: { href: "https://app.example.test/settings" } });
    try {
      const loaded = await initializeFederatedUiPlugins(
        selection({ ...release, artifacts: { web: { entry, expose: "./ui" } } }),
      );
      try {
        expect(loaded.registry.getSnapshot().toolbar).toEqual([]);
        expect(loaded.registry.getSnapshot().diagnostics).toContainEqual({
          pluginId: "example/draft",
          stage: "load",
          message: "Plugin manifests must use HTTPS, or HTTP on loopback.",
        });
      } finally {
        loaded.dispose();
      }
    } finally {
      rs.unstubAllGlobals();
    }
  });

  it("boots with the built-in layout when the selected replacement plugin is disabled", async () => {
    const layout: UiPluginRelease = {
      format: 1,
      pluginId: "example/layout",
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
      ],
      artifacts: { web: { entry: "/federation/layout/mf-manifest.json", expose: "./ui" } },
    };
    const loader = rs.fn(async () => ({
      uiPlugin: {
        pluginId: layout.pluginId,
        releaseId: layout.releaseId,
        hostApiVersion: layout.hostApiVersion,
        target: "web",
        contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
      },
    }));
    const loaded = await initializeFederatedUiPlugins(
      {
        format: 1,
        plugins: [{ enabled: false, release: layout }],
        selectedReplacement: "example/layout/compact",
      },
      loader,
    );
    try {
      expect(loader).not.toHaveBeenCalled();
      expect(loaded.registry.getSnapshot().replacement).toBeNull();
      expect(loaded.registry.getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
  });

  it.each([
    {
      name: "unreachable",
      selected: release,
      load: () => Promise.reject(new Error("Artifact unavailable")),
    },
    {
      name: "incompatible",
      selected: { ...release, reactVersion: "0.0.0" },
      load: () => Promise.resolve(moduleFor()),
    },
    {
      name: "built for a different release",
      selected: release,
      load: () => Promise.resolve(moduleFor({ ...release, releaseId: "different-release" })),
    },
  ])("preserves required validation when a release is $name", async ({ selected, load }) => {
    const loader = rs.fn(load);
    const loaded = await initializeFederatedUiPlugins(selection(selected), loader);
    try {
      expect(loaded.registry.getSnapshot().toolbar).toEqual([]);
      expect(loaded.registry.getSnapshot().diagnostics).toContainEqual(
        expect.objectContaining({ pluginId: "example/draft", stage: "load" }),
      );
      expect(loaded.registry.validate(intent)).toMatchObject({
        decision: "reject",
        contributionId: "example/draft/validate",
      });
      if (selected.reactVersion === "0.0.0") expect(loader).not.toHaveBeenCalled();
      else expect(loader).toHaveBeenCalledOnce();
    } finally {
      loaded.dispose();
    }
  });

  it("starts without a stalled artifact and ignores the result after the deadline", async () => {
    const pending = Promise.withResolvers<unknown>();
    const activate = rs.fn();
    rs.useFakeTimers();
    try {
      const startup = initializeFederatedUiPlugins(selection(), () => pending.promise);
      await rs.advanceTimersByTimeAsync(10_000);
      const loaded = await startup;
      try {
        expect(getUiComposition().validate(intent)).toMatchObject({
          decision: "reject",
          contributionId: "example/draft/validate",
        });
        pending.resolve(moduleFor(release, activate));
        await pending.promise;
        expect(activate).not.toHaveBeenCalled();
        expect(getUiComposition().getSnapshot().toolbar).toEqual([]);
        expect(getUiComposition().validate(intent)).toMatchObject({
          decision: "reject",
          contributionId: "example/draft/validate",
        });
      } finally {
        loaded.dispose();
      }
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps serving the latest policy without activating a superseded artifact", async () => {
    const pending = Promise.withResolvers<unknown>();
    const currentActivation = rs.fn();
    const supersededActivation = rs.fn();
    const first = initializeFederatedUiPlugins(selection(), () => pending.promise);
    const latest = await initializeFederatedUiPlugins(selection(), async () =>
      moduleFor(release, currentActivation, "Review the current draft"),
    );
    try {
      pending.resolve(moduleFor(release, supersededActivation));
      (await first).dispose();

      expect(currentActivation).toHaveBeenCalledOnce();
      expect(supersededActivation).not.toHaveBeenCalled();
      expect(
        getUiComposition()
          .getSnapshot()
          .toolbar.map(({ id }) => id),
      ).toEqual(["example/draft/action"]);
      expect(getUiComposition().validate(intent)).toEqual({
        decision: "reject",
        message: "Review the current draft",
        contributionId: "example/draft/validate",
      });
    } finally {
      latest.dispose();
    }
  });
});

describe("web service dependencies", () => {
  const label = defineFeatureService({
    id: "example/label",
    version: "1",
    scope: "environment",
    target: "web",
    input: Schema.String,
    output: Schema.String,
    error: Schema.Never,
  });
  const token = { id: label.id, version: label.version, scope: label.scope, target: label.target };
  const provider: UiPluginRelease = {
    format: 1,
    pluginId: "example/label-provider",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [],
    artifacts: { web: { entry: "/federation/provider/mf-manifest.json", expose: "./ui" } },
    providedServices: [{ localId: "label", token }],
  };
  const consumer: UiPluginRelease = {
    ...release,
    pluginId: "example/label-consumer",
    contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
    requiredServices: [{ localId: "label", token, providers: [provider.pluginId] }],
  };
  const modules = (events: string[], failProvider = false) => ({
    [provider.pluginId]: {
      uiPlugin: {
        pluginId: provider.pluginId,
        releaseId: provider.releaseId,
        hostApiVersion: provider.hostApiVersion,
        target: "web",
        contributions: [],
        providedServices: [
          implementFeatureService({
            localId: "label",
            definition: label,
            acquire: Effect.succeed((text: string) => Effect.succeed(`${text}!`)),
          }),
        ],
        activate: () => {
          events.push("provider:activate");
          if (failProvider) throw new Error("Provider activation failed.");
        },
      },
    },
    [consumer.pluginId]: {
      uiPlugin: {
        pluginId: consumer.pluginId,
        releaseId: consumer.releaseId,
        hostApiVersion: consumer.hostApiVersion,
        target: "web",
        contributions: [{ localId: "action", kind: "toolbar", Component: () => null }],
        activate: (onCleanup: (cleanup: () => void) => void) => {
          events.push("consumer:activate");
          onCleanup(() => events.push("consumer:cleanup"));
        },
      },
    },
  });
  const compose = (
    plugins: ReadonlyArray<UiPluginRelease>,
    events: string[],
    failProvider = false,
  ) => {
    const loaded = modules(events, failProvider);
    return initializeFederatedUiPlugins(
      { format: 1, plugins: plugins.map((entry) => ({ enabled: true, release: entry })) },
      async (entry) => loaded[entry.pluginId as keyof typeof loaded],
    );
  };
  const withheld = () =>
    getUiComposition()
      .getSnapshot()
      .diagnostics.flatMap(({ pluginId, unavailable }) =>
        unavailable === undefined ? [] : [[pluginId, unavailable]],
      );

  effectIt.effect.each([
    ["provider first", [provider, consumer]],
    ["consumer first", [consumer, provider]],
  ] as const)("activates providers before consumers (%s)", ([, order]) =>
    Effect.gen(function* () {
      const events: string[] = [];
      const composed = yield* Effect.promise(() => compose(order, events));
      yield* Effect.addFinalizer(() => Effect.sync(composed.dispose));
      expect(events).toEqual(["provider:activate", "consumer:activate"]);
      expect(withheld()).toEqual([]);
      const owner = {
        environmentId: EnvironmentId.make("environment"),
        projectId: null,
        threadId: null,
        session: {} as RpcSession,
      };
      const container = getWebServiceContainer();
      const release = container.retain(owner);
      yield* Effect.addFinalizer(() => Effect.sync(release));
      yield* Effect.promise(() => container.whenAcquired(owner));
      const binding = yield* resolveFeatureService("label", label).pipe(
        Effect.provideService(FeatureServices, container.bind(owner, consumer.pluginId)),
      );
      if (binding.status !== "bound") throw new Error("Expected a bound web service");
      const value = yield* binding.invoke("ready").pipe(
        Effect.provideService(FeatureServiceInvocation, {
          scope: { type: "environment", environmentId: owner.environmentId },
          principal: { sessionId: "web-client" },
          pluginId: consumer.pluginId,
          consumerPluginId: consumer.pluginId,
        }),
        Effect.scoped,
      );
      expect(value).toBe("ready!");
    }).pipe(Effect.scoped),
  );

  it("plans a missing required provider before the consumer can activate", async () => {
    const events: string[] = [];
    const composed = await compose([consumer], events);
    try {
      expect(events).toEqual([]);
      expect(withheld()).toEqual([[consumer.pluginId, "missing-service"]]);
      expect(getUiComposition().getSnapshot().toolbar).toEqual([]);
    } finally {
      composed.dispose();
    }
  });

  it.each([
    ["provider first", [provider, consumer]],
    ["consumer first", [consumer, provider]],
  ] as const)("withholds a consumer whose provider failed to activate (%s)", async (_, order) => {
    const events: string[] = [];
    const composed = await compose(order, events, true);
    try {
      expect(events).toEqual(["provider:activate"]);
      expect(withheld()).toEqual([[consumer.pluginId, "unavailable-provider"]]);
      expect(getUiComposition().getSnapshot().toolbar).toEqual([]);
    } finally {
      composed.dispose();
    }
  });
});

it("never acquires a service added to an ordinary remote during activation", async () => {
  const acquired = rs.fn();
  const remote = moduleFor(release, () => {
    Object.assign(remote.uiPlugin, {
      providedServices: [{ localId: "late", acquire: Effect.sync(acquired) }],
    });
  });
  const installed = await initializeFederatedUiPlugins(selection(), async () => remote);
  using _installed = { [Symbol.dispose]: installed.dispose };
  const container = getWebServiceContainer();
  const owner = {
    environmentId: EnvironmentId.make("ordinary"),
    projectId: null,
    threadId: null,
    session: {} as RpcSession,
  };
  using _lease = { [Symbol.dispose]: container.retain(owner) };
  await container.whenAcquired(owner);
  expect(installed.registry.getSnapshot().toolbar).toHaveLength(1);
  expect(acquired).not.toHaveBeenCalled();
});

it("runs no plugin command when a shortcut matches several available ones", () => {
  rs.stubGlobal("Element", Object);
  rs.stubGlobal("window", {});
  using _globals = { [Symbol.dispose]: () => rs.unstubAllGlobals() };
  const command = (id: string, available: boolean) => ({
    id,
    scope: "environment",
    shortcut: { code: "KeyK", shift: true, alt: false },
    available: () => available,
  });
  const match = (...commands: ReturnType<typeof command>[]) =>
    pluginCommandForKeyDown(
      { getSnapshot: () => ({ commands }) } as never,
      { environmentId: EnvironmentId.make("environment") },
      {
        code: "KeyK",
        ctrlKey: true,
        metaKey: false,
        shiftKey: true,
        altKey: false,
        getModifierState: () => false,
      } as never,
      false,
    )?.id;

  expect(match(command("a", true), command("b", true))).toBeUndefined();
  expect(match(command("a", false), command("b", true))).toBe("b");
});
