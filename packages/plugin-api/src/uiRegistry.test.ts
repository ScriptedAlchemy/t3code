import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";

import { createComposerController, type ComposerIntent, type UiPlugin } from "./ui.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import {
  COMPOSER_LAYOUT_SLOTS,
  type UiPluginRelease,
  type UiPluginSelection,
} from "./uiRelease.ts";

const release = (overrides: Partial<UiPluginRelease> = {}): UiPluginRelease => ({
  format: 1,
  pluginId: "example/action",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  artifacts: { web: { entry: "/plugins/action/mf-manifest.json", expose: "./ui" } },
  ...overrides,
});

const selection = (
  releases: ReadonlyArray<UiPluginRelease>,
  selectedReplacement?: string,
): UiPluginSelection => ({
  format: 1,
  plugins: releases.map((entry) => ({ enabled: true, release: entry })),
  ...(selectedReplacement === undefined ? {} : { selectedReplacement }),
});

const moduleFor = (selected: UiPluginRelease, overrides: Partial<UiPlugin> = {}) => ({
  uiPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web" as const,
    contributions: selected.contributions.map((entry) =>
      entry.kind === "composer.intent.validate"
        ? {
            localId: entry.localId,
            kind: entry.kind,
            validate: () => ({ decision: "allow" as const }),
          }
        : { localId: entry.localId, kind: entry.kind, Component: () => null },
    ),
    ...overrides,
  },
});

const intent = (): ComposerIntent => ({
  submissionTarget: "provider-turn",
  dispatchMode: "auto",
  snapshot: {
    environmentId: "environment-a",
    projectId: "project-a",
    threadId: "thread-a",
    draftKey: "draft-a",
    revision: 1,
    text: "Draft text",
    attachmentCount: 1,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
  },
});

const policyRelease = () =>
  release({
    contributions: [
      { localId: "policy", kind: "composer.intent.validate", required: true, order: 0 },
    ],
  });

describe("composer UI composition registry", () => {
  it("publishes collection policy ownership and restores the host list on unload", () => {
    const selected = release({
      contributions: [
        {
          localId: "collection",
          kind: "sidebar.collection",
          fields: ["visibility", "order"],
          order: 0,
        },
      ],
    });
    const duplicate = release({ ...selected, pluginId: "example/second" });
    expect(() => createComposerUiRegistry(selection([selected, duplicate]))).toThrow(
      "both own ordering",
    );
    const registry = createComposerUiRegistry(selection([selected]));
    expect(registry.getSnapshot().sidebarCollections).toEqual([]);
    const unregister = registry.register(
      selected,
      moduleFor(selected, {
        contributions: [
          {
            localId: "collection",
            kind: "sidebar.collection",
            select: ({ threads }) => ({ hiddenKeys: threads.map(({ key }) => key) }),
          },
        ],
      }),
    );
    expect(registry.getSnapshot().sidebarCollections).toHaveLength(1);
    const input = {
      threads: [
        {
          key: "routed",
          environmentId: "env",
          projectId: "project",
          threadId: "thread",
          title: "Routed",
          parentThreadId: null,
          policy: { pluginId: "plugin", localId: "worker" },
        },
      ],
      protectedKeys: [],
      hasUnloadedSettledThreads: true,
    };
    expect([...registry.selectSidebarCollection(input).hiddenKeys]).toEqual(["routed"]);
    unregister();
    expect(registry.getSnapshot().sidebarCollections).toEqual([]);
    expect(registry.selectSidebarCollection(input).hiddenKeys.size).toBe(0);
    registry.dispose();
  });
  it("keeps view ownership, selection and ordering scoped to the declared surface", () => {
    const views = release({
      contributions: [
        {
          localId: "outer",
          kind: "view.decorator",
          surface: "file.preview",
          order: 1,
          before: ["example/action/inner"],
        },
        { localId: "inner", kind: "view.decorator", surface: "file.preview", order: 0 },
        { localId: "file", kind: "view.replacement", surface: "file.preview", order: 0 },
        { localId: "message", kind: "view.replacement", surface: "timeline.message", order: 0 },
      ],
    });
    const selected: UiPluginSelection = {
      ...selection([views]),
      selectedViews: { "file.preview": "example/action/file" },
    };
    const registry = createComposerUiRegistry(selected);
    const remote = {
      uiPlugin: {
        ...views,
        target: "web",
        contributions: views.contributions.map((entry) => ({ ...entry, Component: () => null })),
      },
    };
    const unload = registry.register(views, remote);
    expect(
      registry
        .getSnapshot()
        .views.filter((entry) => entry.kind === "view.decorator")
        .map((entry) => entry.id),
    ).toEqual(["example/action/outer", "example/action/inner"]);
    expect(
      registry
        .getSnapshot()
        .views.filter((entry) => entry.selected)
        .map((entry) => entry.id),
    ).toEqual(["example/action/file"]);
    registry.reportRenderFailure("example/action/file", new Error("view failed"));
    expect(registry.getSnapshot().views.some((entry) => entry.id === "example/action/file")).toBe(
      false,
    );
    expect(
      registry.getSnapshot().views.some((entry) => entry.id === "example/action/message"),
    ).toBe(true);
    unload();
    expect(registry.getSnapshot().views).toEqual([]);
    const restore = registry.register(views, remote);
    expect(registry.getSnapshot().views.some((entry) => entry.selected)).toBe(true);
    restore();
    expect(() =>
      createComposerUiRegistry({
        ...selected,
        selectedViews: { "timeline.message": "example/action/file" },
      }),
    ).toThrow("selected surface");
    const wrongSurface = release({
      contributions: [
        {
          localId: "file",
          kind: "view.decorator",
          surface: "file.preview",
          order: 0,
          before: ["example/action/message"],
        },
        { localId: "message", kind: "view.decorator", surface: "timeline.message", order: 0 },
      ],
    });
    expect(() => createComposerUiRegistry(selection([wrongSurface]))).toThrow("same surface");
    const mismatched = {
      uiPlugin: {
        ...remote.uiPlugin,
        contributions: remote.uiPlugin.contributions.map((entry) => ({
          ...entry,
          surface: "settings.section",
        })),
      },
    };
    expect(() => registry.register(views, mismatched)).toThrow("declared view surface");
    registry.dispose();
  });

  it("keeps the editor, PR layout and settings usable after a browser panel unloads", () => {
    const editor = release({
      pluginId: "example/editor",
      contributions: [{ localId: "text", kind: "composer.editor", order: 0 }],
    });
    const review = release({
      pluginId: "example/review",
      contributions: [{ localId: "diff", kind: "pull-request.code-view", label: "Diff", order: 0 }],
    });
    const settings = release({
      pluginId: "example/settings",
      contributions: [{ localId: "page", kind: "settings.page", title: "Options", order: 0 }],
    });
    const browser = release({
      pluginId: "example/browser",
      contributions: [{ localId: "panel", kind: "browser.panel", order: 0 }],
    });
    const releases = [editor, review, settings, browser];
    for (const order of [releases, [...releases].reverse()]) {
      const registry = createComposerUiRegistry({
        ...selection(releases),
        selectedEditor: "example/editor/text",
      });
      const cleanups = new Map(
        order.map((item) => [item, registry.register(item, moduleFor(item))]),
      );
      expect(registry.getSnapshot().browserPanels.map((panel) => panel.id)).toEqual([
        "example/browser/panel",
      ]);
      cleanups.get(browser)!();
      const snapshot = registry.getSnapshot();
      expect(snapshot.browserPanels).toEqual([]);
      expect(snapshot.editor?.id).toBe("example/editor/text");
      expect(snapshot.pullRequestCodeViews.map((view) => view.id)).toEqual(["example/review/diff"]);
      expect(snapshot.pages.map((page) => page.id)).toEqual(["example/settings/page"]);
    }
  });

  it("mounts only the selected editor and restores the original after failure or removal", () => {
    const first = release({
      contributions: [{ localId: "text", kind: "composer.editor", order: 0 }],
    });
    const other = { ...first, pluginId: "example/other" };
    const id = "example/action/text";
    const registry = createComposerUiRegistry({ ...selection([first, other]), selectedEditor: id });
    registry.register(other, moduleFor(other));
    expect(registry.getSnapshot().editor).toBeNull();
    const remove = registry.register(first, moduleFor(first));
    expect(registry.getSnapshot().editor?.id).toBe(id);
    registry.reportRenderFailure(id, new Error("editor failed"));
    expect(registry.getSnapshot().editor).toBeNull();
    remove();
    registry.register(first, moduleFor(first))();
    expect(registry.getSnapshot().editor).toBeNull();
  });

  it("mounts only the selected complete layout and restores the original after failure or removal", () => {
    const first = release({
      contributions: [
        { localId: "text", kind: "composer.layout", slots: [...COMPOSER_LAYOUT_SLOTS], order: 0 },
      ],
    });
    const other = { ...first, pluginId: "example/other" };
    const id = "example/action/text";
    const registry = createComposerUiRegistry({ ...selection([first, other]), selectedLayout: id });
    registry.register(other, moduleFor(other));
    expect(registry.getSnapshot().layout).toBeNull();
    const remove = registry.register(first, moduleFor(first));
    expect(registry.getSnapshot().layout?.id).toBe(id);
    registry.reportRenderFailure(id, new Error("layout failed"));
    expect(registry.getSnapshot().layout).toBeNull();
    remove();
    registry.register(first, moduleFor(first))();
    expect(registry.getSnapshot().layout).toBeNull();
  });

  it("resolves constraints before activation and keeps ordering independent of load completion", () => {
    const first = release({
      pluginId: "example/a",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const second = release({
      pluginId: "example/b",
      contributions: [
        { localId: "action", kind: "toolbar", order: 0, after: ["example/a/action"] },
      ],
    });
    const third = release({
      pluginId: "example/c",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const registry = createComposerUiRegistry(selection([third, second, first]));
    registry.register(third, moduleFor(third));
    registry.register(second, moduleFor(second));
    registry.register(first, moduleFor(first));
    expect(registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual([
      "example/a/action",
      "example/b/action",
      "example/c/action",
    ]);
    registry.dispose();
  });

  it("keeps an enabled contribution usable when its ordering dependency is disabled", () => {
    const first = release({
      pluginId: "example/a",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const second = release({
      pluginId: "example/b",
      contributions: [
        { localId: "action", kind: "toolbar", order: 0, after: ["example/a/action"] },
      ],
    });
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [
        { enabled: false, release: first },
        { enabled: true, release: second },
      ],
    });
    registry.register(second, moduleFor(second));
    expect(registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual(["example/b/action"]);
    registry.dispose();
  });

  it.each([
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, after: ["missing/plugin/action"] },
      ],
    },
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, after: ["example/action/b"] },
        { localId: "b", kind: "toolbar", order: 0, after: ["example/action/a"] },
      ],
    },
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, before: ["example/action/b"] },
        { localId: "b", kind: "decorator", order: 0 },
      ],
    },
  ] as const)(
    "rejects missing dependencies, cycles and cross-kind constraints",
    ({ contributions }) => {
      expect(() => createComposerUiRegistry(selection([release({ contributions })]))).toThrow(
        Error,
      );
    },
  );

  it("requires explicit replacement selection and falls back when that contribution fails", () => {
    const layout = release({
      pluginId: "example/layout",
      contributions: [
        { localId: "first", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
        { localId: "second", kind: "replacement", order: 1, slots: ["controls", "toolbar"] },
        { localId: "frame", kind: "decorator", order: 0 },
      ],
    });
    const unselected = createComposerUiRegistry(selection([layout]));
    unselected.register(layout, moduleFor(layout));
    expect(unselected.getSnapshot().replacement).toBeNull();
    unselected.dispose();
    const registry = createComposerUiRegistry(selection([layout], "example/layout/second"));
    registry.register(layout, moduleFor(layout));
    expect(registry.getSnapshot().replacement?.id).toBe("example/layout/second");
    registry.reportRenderFailure("example/layout/second", new Error("render failed"));
    expect(registry.getSnapshot().replacement).toBeNull();
    expect(registry.getSnapshot().decorators.map((entry) => entry.id)).toEqual([
      "example/layout/frame",
    ]);
    expect(registry.getSnapshot().diagnostics).toContainEqual(
      expect.objectContaining({
        pluginId: "example/layout",
        contributionId: "example/layout/second",
        stage: "render",
      }),
    );
    registry.dispose();
  });

  it("owns partial activation cleanup and runs every finalizer once despite failures", () => {
    const selected = release();
    const registry = createComposerUiRegistry(selection([selected]));
    const finalized: string[] = [];
    const activationError = new Error("activation failed");
    expect(() =>
      registry.register(
        selected,
        moduleFor(selected, {
          activate: (onCleanup) => {
            onCleanup(() => {
              finalized.push("first");
            });
            onCleanup(() => {
              finalized.push("second");
              throw new Error("cleanup failed");
            });
            throw activationError;
          },
        }),
      ),
    ).toThrow(activationError);
    expect([...finalized].sort()).toEqual(["first", "second"]);
    expect(registry.getSnapshot().toolbar).toEqual([]);
    expect(
      registry
        .getSnapshot()
        .diagnostics.map((entry) => entry.stage)
        .sort(),
    ).toEqual(["activation", "cleanup"]);
    const remove = registry.register(
      selected,
      moduleFor(selected, {
        activate: (onCleanup) => {
          onCleanup(() => {
            finalized.push("active");
          });
        },
      }),
    );
    remove();
    remove();
    const removeAgain = registry.register(
      selected,
      moduleFor(selected, {
        activate: (onCleanup) => {
          onCleanup(() => {
            finalized.push("new");
          });
        },
      }),
    );
    remove();
    expect(registry.getSnapshot().toolbar).toHaveLength(1);
    registry.dispose();
    removeAgain();
    registry.dispose();
    expect([...finalized].sort()).toEqual(["active", "first", "new", "second"]);
    expect(() => registry.register(selected, moduleFor(selected))).toThrow(Error);
  });
});

describe("composer intent validation", () => {
  it("blocks missing required policy through load failure and cleanup, while questions remain answerable", () => {
    const selected = policyRelease();
    const registry = createComposerUiRegistry(selection([selected]));
    expect(registry.validate(intent())).toMatchObject({
      decision: "reject",
      contributionId: "example/action/policy",
    });
    registry.markUnavailable(selected.pluginId, new Error("remote is missing"));
    expect(registry.getSnapshot().diagnostics).toContainEqual(
      expect.objectContaining({ pluginId: "example/action", stage: "load" }),
    );
    expect(registry.validate(intent()).decision).toBe("reject");
    expect(registry.validate({ ...intent(), submissionTarget: "pending-user-input" })).toEqual({
      decision: "allow",
    });
    const remove = registry.register(selected, moduleFor(selected));
    expect(registry.validate(intent())).toEqual({ decision: "allow" });
    remove();
    expect(registry.validate(intent()).decision).toBe("reject");
    registry.dispose();
  });

  it.each([
    () => {
      throw new Error("policy failed");
    },
    () => undefined,
    () => ({ decision: "reject", message: "" }),
    () => Promise.resolve({ decision: "allow" }),
    (value: ComposerIntent) => {
      Object.assign(value.snapshot, { text: "changed" });
      return { decision: "allow" };
    },
  ])("fails closed for invalid, asynchronous or throwing policy implementations", (validate) => {
    const selected = policyRelease();
    const registry = createComposerUiRegistry(selection([selected]));
    registry.register(selected, {
      uiPlugin: {
        ...moduleFor(selected).uiPlugin,
        contributions: [{ localId: "policy", kind: "composer.intent.validate", validate }],
      },
    });
    const captured = intent();
    expect(registry.validate(captured)).toMatchObject({
      decision: "reject",
      contributionId: "example/action/policy",
    });
    expect(captured.snapshot.text).toBe("Draft text");
    expect(registry.getSnapshot().diagnostics[0]?.stage).toBe("validation");
    registry.dispose();
  });

  it("stops at the first rejection and preserves policy when an unrelated visual contribution fails", () => {
    const selected = release({
      contributions: [
        { localId: "first", kind: "composer.intent.validate", required: true, order: 0 },
        { localId: "later", kind: "composer.intent.validate", required: true, order: 1 },
        { localId: "button", kind: "toolbar", order: 0 },
      ],
    });
    const registry = createComposerUiRegistry(selection([selected]));
    let laterRan = false;
    registry.register(
      selected,
      moduleFor(selected, {
        contributions: [
          {
            localId: "first",
            kind: "composer.intent.validate",
            validate: () => ({ decision: "reject", message: "Review draft" }),
          },
          {
            localId: "later",
            kind: "composer.intent.validate",
            validate: () => {
              laterRan = true;
              return { decision: "allow" };
            },
          },
          { localId: "button", kind: "toolbar", Component: () => null },
        ],
      }),
    );
    registry.reportRenderFailure("example/action/button", new Error("button crashed"));
    expect(registry.validate(intent())).toEqual({
      decision: "reject",
      message: "Review draft",
      contributionId: "example/action/first",
    });
    expect(laterRan).toBe(false);
    registry.dispose();
  });
});

describe("retained composer controller", () => {
  it("fences draft and run actions by revision and delegates mode choices to the host", () => {
    const initial = {
      ...intent().snapshot,
      runId: "run-a",
      runtimeMode: "auto" as const,
      availableRuntimeModes: ["auto", "full-access"] as const,
      interactionMode: "default" as const,
      availableInteractionModes: ["default", "plan"] as const,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "known" },
      availableModels: [{ instanceId: "codex", model: "known" }],
    };
    const calls: unknown[] = [];
    const owner = createComposerController(initial, {
      appendText: (...args) => {
        calls.push(["append", ...args]);
        return true;
      },
      replaceText: (...args) => {
        calls.push(["replace", ...args]);
        return true;
      },
      requestSubmit: (...args) => {
        calls.push(["submit", ...args]);
        return true;
      },
      requestCancel: (...args) => {
        calls.push(["cancel", ...args]);
        return true;
      },
      requestRuntimeMode: (...args) => {
        calls.push(["mode", ...args]);
        return true;
      },
      requestInteractionMode: (...args) => {
        calls.push(["interaction", ...args]);
        return true;
      },
      requestModelSelection: (...args) => {
        calls.push(["model", ...args]);
        return true;
      },
      removeContext: (...args) => {
        calls.push(["remove", ...args]);
        return true;
      },
    });
    const { actions } = owner.controller;
    const stale = { expectedRevision: 0 };
    expect(actions.appendText("wrong draft", stale)).toBe(false);
    expect(actions.replaceText("wrong draft", stale)).toBe(false);
    expect(actions.requestSubmit({ ...stale, dispatchMode: "restart" })).toBe(false);
    expect(actions.requestCancel(stale)).toBe(false);
    expect(actions.requestRuntimeMode("full-access", stale)).toBe(false);
    expect(actions.requestInteractionMode("plan", stale)).toBe(false);
    expect(actions.requestModelSelection(initial.modelSelection, stale)).toBe(false);
    expect(actions.removeContext("wrong-context", stale)).toBe(false);
    expect(calls).toEqual([]);

    const current = { expectedRevision: initial.revision };
    expect(actions.appendText(" suffix", current)).toBe(true);
    expect(actions.replaceText("replacement", current)).toBe(true);
    expect(actions.requestSubmit({ ...current, dispatchMode: "queue" })).toBe(true);
    expect(actions.requestRuntimeMode("full-access", current)).toBe(true);
    expect(actions.requestInteractionMode("plan", current)).toBe(true);
    expect(actions.requestModelSelection(initial.modelSelection, current)).toBe(true);
    expect(actions.removeContext("context-a", current)).toBe(true);
    expect(calls).toEqual([
      ["append", " suffix", current],
      ["replace", "replacement", current],
      ["submit", { ...current, dispatchMode: "queue" }],
      ["mode", "full-access", current],
      ["interaction", "plan", current],
      ["model", initial.modelSelection, current],
      ["remove", "context-a", current],
    ]);
    expect(() =>
      Object.assign(owner.controller.getSnapshot().availableRuntimeModes!, {
        0: "auto-accept-edits",
      }),
    ).toThrow(TypeError);
    expect(() =>
      Object.assign(owner.controller.getSnapshot().modelSelection!, { model: "other" }),
    ).toThrow(TypeError);
    expect(() =>
      Object.assign(owner.controller.getSnapshot().availableModels![0]!, { model: "other" }),
    ).toThrow(TypeError);

    owner.publish({ ...initial, revision: 2, runId: "run-b" });
    expect(actions.requestCancel(current)).toBe(false);
    expect(actions.requestCancel({ expectedRevision: 2 })).toBe(true);
    expect(calls.at(-1)).toEqual(["cancel", { expectedRevision: 2 }]);
    owner.dispose();
    expect(actions.requestCancel()).toBe(false);
    expect(actions.requestRuntimeMode("auto")).toBe(false);
    expect(actions.requestInteractionMode("plan")).toBe(false);
    expect(actions.requestModelSelection(initial.modelSelection)).toBe(false);
    expect(actions.requestSubmit()).toBe(false);
    expect(calls).toHaveLength(8);
  });

  it("keeps immutable snapshots and rejects stale actions until the owner reconnects", () => {
    const initial = intent().snapshot;
    let text = initial.text;
    const owner = createComposerController(initial, {
      appendText: (suffix) => {
        text += suffix;
      },
      replaceText: (next) => {
        text = next;
      },
      requestSubmit: () => true,
    });
    const firstSnapshot = owner.controller.getSnapshot();
    expect(owner.controller.actions.requestCancel()).toBe(false);
    expect(owner.controller.actions.requestRuntimeMode("auto")).toBe(false);
    expect(owner.controller.actions.requestInteractionMode("plan")).toBe(false);
    expect(
      owner.controller.actions.requestModelSelection({ instanceId: "codex", model: "known" }),
    ).toBe(false);
    let changes = 0;
    const unsubscribe = owner.controller.subscribe(() => {
      changes++;
    });
    owner.publish({ ...initial });
    expect(changes).toBe(0);
    owner.controller.actions.appendText(" suffix");
    owner.publish({ ...initial, text, revision: 2 });
    expect(changes).toBe(1);
    expect(firstSnapshot.text).toBe("Draft text");
    expect(() => Object.assign(owner.controller.getSnapshot(), { text: "outside change" })).toThrow(
      TypeError,
    );
    expect(owner.controller.getSnapshot().text).toBe("Draft text suffix");
    expect(() => owner.publish({ ...initial, environmentId: "environment-b" })).toThrow(Error);
    expect(owner.controller.getSnapshot().environmentId).toBe("environment-a");
    owner.dispose();
    expect(owner.controller.actions.replaceText("wrong draft")).toBe(false);
    expect(text).toBe("Draft text suffix");
    owner.resume();
    owner.controller.actions.replaceText("reconnected");
    expect(text).toBe("reconnected");
    unsubscribe();
    owner.dispose();
  });
});
