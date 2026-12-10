import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveHostRemoteEntry } from "./host";
import { getUiComposition } from "./uiComposition";
import { initializeFederatedUiPlugins } from "./uiPlugins";

const mocks = vi.hoisted(() => ({ loadHostRemote: vi.fn() }));

vi.mock("./host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./host")>()),
  loadHostRemote: mocks.loadHostRemote,
}));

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
  },
};

describe("UI release startup", () => {
  it.each(["missing", "failed", "ready"] as const)(
    "only activates a consumer after its required provider is ready (%s)",
    async (state) => {
      const token = {
        id: "example/service",
        version: "1",
        target: "web",
        scope: "thread",
      } as const;
      const definition = defineFeatureService({
        ...token,
        input: Schema.String,
        output: Schema.String,
        error: Schema.String,
      });
      const provider: UiPluginRelease = {
        ...release,
        pluginId: "example/provider",
        providedServices: [{ localId: "service", token }],
      };
      const consumer: UiPluginRelease = {
        ...release,
        requiredServices: [{ localId: "required", token, providers: [provider.pluginId] }],
      };
      const plugins = [consumer, ...(state === "missing" ? [] : [provider])];
      const events: string[] = [];
      const loaded = await initializeFederatedUiPlugins(
        { format: 1, plugins: plugins.map((release) => ({ enabled: true, release })) },
        async (selected) => {
          if (selected.pluginId === consumer.pluginId)
            return moduleFor(consumer, () => {
              events.push("consumer");
            });
          const module = moduleFor(provider, () => {
            events.push("provider");
            if (state === "failed") throw new Error("Activation failed");
          });
          return {
            uiPlugin: {
              ...module.uiPlugin,
              providedServices: [
                implementFeatureService({
                  localId: "service",
                  definition,
                  acquire: Effect.succeed((value: string) => Effect.succeed(value)),
                }),
              ],
            },
          };
        },
      );
      try {
        expect(events).toEqual(
          state === "ready" ? ["provider", "consumer"] : state === "failed" ? ["provider"] : [],
        );
        if (state !== "ready")
          expect(loaded.registry.getSnapshot().diagnostics).toContainEqual(
            expect.objectContaining({
              pluginId: consumer.pluginId,
              message:
                state === "missing" ? "missing-service:required" : "unavailable-provider:required",
            }),
          );
      } finally {
        loaded.dispose();
      }
    },
  );
  it.each([
    "http://plugins.example.test/draft/mf-manifest.json",
    "http://192.168.1.20:3111/draft/mf-manifest.json",
  ])("refuses a UI plugin served over plain HTTP from a non-loopback host at %s", async (entry) => {
    // The mocked host loader runs the real entry validator before federation lookup, so a refusal
    // cannot be mistaken for a network or runtime failure.
    vi.stubGlobal("window", { location: { href: "https://app.example.test/settings" } });
    mocks.loadHostRemote.mockReset();
    mocks.loadHostRemote.mockImplementation(async ({ entry }: { entry: string }) => {
      resolveHostRemoteEntry(entry, window.location.href);
    });
    try {
      const loaded = await initializeFederatedUiPlugins(
        selection({ ...release, artifacts: { web: { entry, expose: "./ui" } } }),
      );
      try {
        expect(mocks.loadHostRemote).toHaveBeenCalledOnce();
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
      vi.unstubAllGlobals();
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
    const loader = vi.fn(async () => ({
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
    const loader = vi.fn(load);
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
    const activate = vi.fn();
    vi.useFakeTimers();
    try {
      const startup = initializeFederatedUiPlugins(selection(), () => pending.promise);
      await vi.advanceTimersByTimeAsync(10_000);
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
      vi.useRealTimers();
    }
  });

  it("keeps serving the latest policy without activating a superseded artifact", async () => {
    const pending = Promise.withResolvers<unknown>();
    const currentActivation = vi.fn();
    const supersededActivation = vi.fn();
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
