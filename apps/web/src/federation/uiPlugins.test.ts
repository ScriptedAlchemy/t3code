import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { getUiComposition } from "./uiComposition";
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
const moduleFor = (selected = release, activate?: () => void) => ({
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
        validate: () => ({ decision: "allow" }),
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
  it.each(["unreachable", "incompatible", "wrong-export"])(
    "preserves required validation when a release is %s",
    async (failure) => {
      const selected = failure === "incompatible" ? { ...release, reactVersion: "0.0.0" } : release;
      const loader = vi.fn(async () => {
        if (failure === "unreachable") throw new Error("Artifact unavailable");
        return moduleFor({ ...selected, releaseId: "different-release" });
      });
      const loaded = await initializeFederatedUiPlugins(selection(selected), loader);
      try {
        expect(loaded.registry.getSnapshot().toolbar).toEqual([]);
        expect(loaded.registry.getSnapshot().diagnostics).toHaveLength(1);
        expect(loaded.registry.validate(intent)).toMatchObject({
          decision: "reject",
          contributionId: "example/draft/validate",
        });
        expect(
          loaded.registry.validate({ ...intent, submissionTarget: "pending-user-input" }),
        ).toEqual({ decision: "allow" });
        if (failure === "incompatible") expect(loader).not.toHaveBeenCalled();
      } finally {
        loaded.dispose();
      }
    },
  );

  it("never activates an artifact arriving after its startup deadline", async () => {
    const pending = Promise.withResolvers<unknown>();
    const activate = vi.fn();
    vi.useFakeTimers();
    try {
      const startup = initializeFederatedUiPlugins(selection(), () => pending.promise);
      await vi.runAllTimersAsync();
      const loaded = await startup;
      try {
        const unavailable = loaded.registry.getSnapshot();
        expect(unavailable.missingRequiredValidators).toEqual(["example/draft/validate"]);
        pending.resolve(moduleFor(release, activate));
        await pending.promise;
        expect(loaded.registry.getSnapshot()).toBe(unavailable);
        expect(activate).not.toHaveBeenCalled();
      } finally {
        loaded.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not publish or activate a superseded initialization", async () => {
    const pending = Promise.withResolvers<unknown>();
    const staleActivation = vi.fn();
    const first = initializeFederatedUiPlugins(selection(), () => pending.promise);
    const latest = await initializeFederatedUiPlugins(selection(), async () => moduleFor());
    try {
      pending.resolve(moduleFor(release, staleActivation));
      const stale = await first;
      stale.dispose();
      expect(staleActivation).not.toHaveBeenCalled();
      expect(stale.registry.getSnapshot().disposed).toBe(true);
      expect(getUiComposition()).toBe(latest.registry);
      expect(latest.registry.validate(intent)).toEqual({ decision: "allow" });
    } finally {
      latest.dispose();
    }
  });
});
