import { projectFeatureUiRelease } from "./featureReleaseUi.ts";
import { describe, expect, it } from "@rstest/core";

import { projectBrowserFeatures } from "./browserSelection.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { createComposerController, type ComposerIntent, type UiPlugin } from "./ui.ts";
import { selectSidebarCollection } from "./uiCollections.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { BrowserUiPluginRelease, UiPluginRelease, UiPluginSelection } from "./uiRelease.ts";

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

const moduleFor = (selected: BrowserUiPluginRelease, overrides: Partial<UiPlugin> = {}) => ({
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
    interactionMode: "default",
    modelSelection: null,
    availableModels: [],
  },
});

const policyRelease = () =>
  release({
    contributions: [
      { localId: "policy", kind: "composer.intent.validate", required: true, order: 0 },
    ],
  });

describe("composer UI composition registry", () => {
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
    const disabled = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: false, release: first }],
      selectedEditor: id,
    });
    expect(disabled.getSnapshot().editor).toBeNull();
  });

  it.each(["first", "last"])(
    "preserves the editor, PR layout and settings after unloading a browser panel registered %s",
    (position) => {
      const ui = { ...release(), ...featureHostCompatibility };
      const feature = {
        ...ui,
        format: 29,
        operations: [],
        artifacts: {
          ...ui.artifacts,
          node: { entry: "file:///plugins/node/mf-manifest.json", expose: "./feature" },
        },
      } as const;
      const view = { localId: "view", order: 0 };
      const releases = [
        {
          ...ui,
          pluginId: "example/editor",
          contributions: [{ ...view, kind: "composer.editor" }],
        },
        {
          ...ui,
          pluginId: "example/review",
          contributions: [{ ...view, kind: "pull-request.code-view", label: "Diff" }],
        },
        {
          ...feature,
          pluginId: "example/settings",
          contributions: [{ ...view, kind: "settings.page", title: "Options" }],
        },
        {
          ...feature,
          pluginId: "example/browser",
          contributions: [{ ...view, kind: "browser.panel" }],
        },
      ] as const;
      const projected = projectBrowserFeatures({
        format: 1,
        selectedEditor: "example/editor/view",
        plugins: releases.map((item) => ({ enabled: true, release: item })),
      });
      const registry = createComposerUiRegistry(projected);
      const cleaned: string[] = [];
      const order = position === "first" ? projected.plugins.toReversed() : projected.plugins;
      const unregister = new Map<string, () => void>();
      for (const { release: item } of order) {
        const module = moduleFor(item, {
          activate: (onCleanup) => onCleanup(() => cleaned.push(item.pluginId)),
        });
        unregister.set(item.pluginId, registry.register(item, module));
      }
      const before = registry.getSnapshot();
      const Component = expect.any(Function);
      expect(before).toMatchObject({
        editor: { id: "example/editor/view", Component },
        pullRequestCodeViews: [
          { id: "example/review/view", pluginId: "example/review", label: "Diff", Component },
        ],
        settingsPages: [{ id: "example/settings/view", title: "Options", Component }],
        browserPanels: [{ id: "example/browser/view", Component }],
        diagnostics: [],
      });

      unregister.get("example/browser")!();
      expect(cleaned).toEqual(["example/browser"]);
      const after = registry.getSnapshot();
      expect(after.browserPanels).toEqual([]);
      expect(after.editor).toEqual(before.editor);
      expect(after.pullRequestCodeViews).toEqual(before.pullRequestCodeViews);
      expect(after.settingsPages).toEqual(before.settingsPages);
      expect(after.diagnostics).toEqual([]);

      registry.dispose();
      expect(cleaned.sort()).toEqual(releases.map((item) => item.pluginId).sort());
      expect(registry.getSnapshot()).toMatchObject({
        disposed: true,
        editor: null,
        pullRequestCodeViews: [],
        settingsPages: [],
        browserPanels: [],
      });
    },
  );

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

  it.each([
    ["first", false],
    ["last", false],
    ["first", true],
    ["last", true],
  ] as const)(
    "gives sidebar order to the first planned policy when its plugin loads %s (owner fails: %s)",
    (position, ownerFails) => {
      const policy = (pluginId: string, order: number): BrowserUiPluginRelease => ({
        ...release({ pluginId }),
        contributions: [
          {
            localId: "rows",
            kind: "sidebar.collection",
            fields: ["visibility", "order"],
            order,
          },
        ],
      });
      const owner = policy("example/z-owner", 0);
      const other = policy("example/a-other", 1);
      const load = position === "first" ? [owner, other] : [other, owner];
      const registry = createComposerUiRegistry({
        format: 1,
        plugins: load.map((entry) => ({ enabled: true, release: entry })),
      });
      for (const entry of load)
        registry.register(
          entry,
          moduleFor(entry, {
            contributions: [
              {
                localId: "rows",
                kind: "sidebar.collection",
                select: () => {
                  if (entry === other)
                    return { hiddenKeys: ["routed", "worker"], orderedKeys: ["old", "new"] };
                  if (ownerFails) throw new Error("unavailable");
                  return { hiddenKeys: ["archived"], orderedKeys: ["new", "old"] };
                },
              },
            ],
          }),
        );
      const result = selectSidebarCollection(
        {
          threads: ["routed", "worker", "archived", "old", "new"].map((key) => ({
            key,
            environmentId: "environment",
            projectId: "project",
            threadId: key,
            title: key,
            parentThreadId: null,
            policy: { pluginId: "fixture", localId: key === "worker" ? "worker" : "chat" },
          })),
          protectedKeys: ["routed"],
          hasUnloadedSettledThreads: false,
        },
        registry.getSnapshot().sidebarCollections,
      );
      expect(result.orderedKeys).toEqual(ownerFails ? [] : ["new", "old"]);
      expect([...result.hiddenKeys].sort()).toEqual(
        ownerFails ? ["worker"] : ["archived", "worker"],
      );
      expect(result.failedPolicies).toEqual(ownerFails ? ["example/z-owner/rows"] : []);
      // A host admits policies by release, so each names the release that registered it.
      for (const policy of registry.getSnapshot().sidebarCollections) {
        expect(policy.id.startsWith(`${policy.pluginId}/`)).toBe(true);
        expect(policy.releaseId).toEqual(expect.any(String));
      }
    },
  );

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

  it("orders pages and workspace panels by declaration and fences a re-registered release", () => {
    const tools = release({
      pluginId: "example/tools",
      contributions: [
        { localId: "later", kind: "workspace.panel", title: "Later", order: 5 },
        { localId: "index", kind: "navigation.page", title: "Index", order: 1 },
        { localId: "first", kind: "workspace.panel", title: "First", order: 0 },
      ],
    });
    const notes = release({
      pluginId: "example/notes",
      contributions: [
        {
          localId: "pane",
          kind: "workspace.panel",
          title: "Notes",
          order: 0,
          after: ["example/tools/later"],
        },
        { localId: "page", kind: "navigation.page", title: "Notes", order: 0 },
      ],
    });
    const registry = createComposerUiRegistry(selection([notes, tools]));
    const followModule = (selected: UiPluginRelease) =>
      moduleFor(selected, {
        contributions: selected.contributions.map((entry) =>
          entry.kind === "workspace.panel"
            ? {
                localId: entry.localId,
                kind: entry.kind,
                followActiveThread: true as const,
                Component: () => null,
              }
            : { localId: entry.localId, kind: "navigation.page" as const, Component: () => null },
        ),
      });
    registry.register(notes, moduleFor(notes));
    const removeTools = registry.register(tools, followModule(tools));
    const first = registry.getSnapshot();
    expect(first.workspacePanels.map(({ id, title }) => [id, title])).toEqual([
      ["example/tools/first", "First"],
      ["example/tools/later", "Later"],
      ["example/notes/pane", "Notes"],
    ]);
    expect(first.workspacePanels.map((panel) => panel.followActiveThread)).toEqual([
      true,
      true,
      undefined,
    ]);
    expect(first.pages.map(({ id, title }) => [id, title])).toEqual([
      ["example/notes/page", "Notes"],
      ["example/tools/index", "Index"],
    ]);
    const firstInstance = first.workspacePanels[0]!.instanceId;
    expect(first.pages[1]!.instanceId).toBe(firstInstance);
    expect(first.pages[0]!.instanceId).not.toBe(firstInstance);

    removeTools();
    expect(registry.getSnapshot().workspacePanels.map((panel) => panel.id)).toEqual([
      "example/notes/pane",
    ]);
    registry.register(tools, moduleFor(tools));
    removeTools();
    const second = registry.getSnapshot();
    expect(second.workspacePanels.map((panel) => panel.id)).toEqual(
      first.workspacePanels.map((panel) => panel.id),
    );
    expect(second.workspacePanels[0]).toMatchObject({ releaseId: "v1" });
    expect(second.workspacePanels[0]!.followActiveThread).toBeUndefined();
    const secondInstances = new Set(
      [...second.pages, ...second.workspacePanels]
        .filter((entry) => entry.pluginId === tools.pluginId)
        .map((entry) => entry.instanceId),
    );
    expect(secondInstances.size).toBe(1);
    expect(secondInstances.has(firstInstance)).toBe(false);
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

  it.each(["unregister", "replace", "dispose"])(
    "rejects when an earlier validator changes a required registration via %s",
    (action) => {
      const first = policyRelease();
      const later = { ...first, pluginId: "example/later" };
      const registry = createComposerUiRegistry(selection([first, later]));
      const remove = registry.register(later, moduleFor(later));
      registry.register(
        first,
        moduleFor(first, {
          contributions: [
            {
              localId: "policy",
              kind: "composer.intent.validate",
              validate: () => {
                if (action === "dispose") registry.dispose();
                else remove();
                if (action === "replace") registry.register(later, moduleFor(later));
                return { decision: "allow" };
              },
            },
          ],
        }),
      );

      expect(registry.validate(intent()).decision).toBe("reject");
      registry.dispose();
    },
  );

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
      requestInteractionMode: () => true,
      requestModelSelection: () => true,
    });
    const firstSnapshot = owner.controller.getSnapshot();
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

  it("refuses every action that expects a revision other than the current one", () => {
    const initial = intent().snapshot;
    const model = { instanceId: "codex", model: "known" };
    const calls: string[] = [];
    const accept = (name: string) => () => {
      calls.push(name);
      return true;
    };
    const owner = createComposerController(initial, {
      appendText: accept("append"),
      replaceText: accept("replace"),
      requestSubmit: accept("submit"),
      requestInteractionMode: accept("mode"),
      requestModelSelection: accept("model"),
    });
    const { actions } = owner.controller;
    const run = (options?: { readonly expectedRevision: number }) => [
      actions.appendText("text", options),
      actions.replaceText("text", options),
      actions.requestSubmit(options),
      actions.requestInteractionMode("plan", options),
      actions.requestModelSelection(model, options),
    ];
    const all = ["append", "replace", "submit", "mode", "model"];
    const read = { expectedRevision: initial.revision };
    expect(run(read)).toEqual(all.map(() => true));
    expect(calls.splice(0)).toEqual(all);

    owner.publish({ ...initial, text: "Newer text", revision: initial.revision + 1 });
    expect(run(read)).toEqual(all.map(() => false));
    expect(calls).toEqual([]);
    expect(run({ expectedRevision: initial.revision + 1 })).toEqual(all.map(() => true));
    // Without an expected revision an action applies to whatever the draft is now.
    expect(run()).toEqual(all.map(() => true));
    owner.dispose();
  });
});

describe("feature browser contribution registration", () => {
  const feature: BrowserUiPluginRelease = {
    ...release({ pluginId: "tracedecay/workspace" }),
    contributions: [
      { kind: "workspace.panel", localId: "agents", title: "TraceDecay Agents", order: 30 },
      {
        kind: "view.contribution",
        surface: "file.preview.actions",
        localId: "file-relationships",
        order: 30,
      },
      { kind: "navigation.page", localId: "squad", title: "TraceDecay Squad", order: 30 },
      { kind: "search.source", localId: "background-consumers", order: 40 },
      {
        kind: "composer.context.codec",
        localId: "background-context",
        order: 40,
        schemaVersion: 1,
      },
    ],
  };
  const search = async () => ({ results: [] });
  const codec = Object.freeze({
    schemaVersion: 1,
    decode: (value: unknown) => value,
    prepare: () => ({ text: "", sources: [] }),
  });
  const featureModule = (cleanup?: () => void) => ({
    uiPlugin: {
      pluginId: feature.pluginId,
      releaseId: feature.releaseId,
      hostApiVersion: feature.hostApiVersion,
      target: "web",
      contributions: [
        { kind: "workspace.panel", localId: "agents", Component: () => null },
        {
          kind: "view.contribution",
          surface: "file.preview.actions",
          localId: "file-relationships",
          Component: () => null,
        },
        { kind: "navigation.page", localId: "squad", Component: () => null },
        { kind: "search.source", localId: "background-consumers", search },
        { kind: "composer.context.codec", localId: "background-context", codec },
      ],
      ...(cleanup && {
        activate: (onCleanup: (cleanup: () => void) => void) => onCleanup(cleanup),
      }),
    },
  });
  const registered = (registry: ReturnType<typeof createComposerUiRegistry>) => {
    const snapshot = registry.getSnapshot();
    return {
      panels: snapshot.workspacePanels.map(({ id }) => id),
      pages: snapshot.pages.map(({ id }) => id),
      views: snapshot.views.map(({ id, surface }) => [id, surface]),
      searchSources: snapshot.searchSources.map(({ id }) => id),
      contextCodecs: snapshot.contextCodecs.map(({ id, schemaVersion }) => [id, schemaVersion]),
    };
  };

  it("registers all five kinds with one fenced instance and removes them on cleanup", () => {
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: feature }],
    });
    let cleaned = 0;
    const unregister = registry.register(
      feature,
      featureModule(() => cleaned++),
    );
    expect(registered(registry)).toEqual({
      panels: ["tracedecay/workspace/agents"],
      pages: ["tracedecay/workspace/squad"],
      views: [["tracedecay/workspace/file-relationships", "file.preview.actions"]],
      searchSources: ["tracedecay/workspace/background-consumers"],
      contextCodecs: [["tracedecay/workspace/background-context", 1]],
    });
    const snapshot = registry.getSnapshot();
    expect(snapshot.searchSources[0]).toMatchObject({ pluginId: feature.pluginId, search });
    expect(snapshot.contextCodecs[0]?.codec).toBe(codec);
    const instances = new Set(
      [
        ...snapshot.workspacePanels,
        ...snapshot.pages,
        ...snapshot.views,
        ...snapshot.searchSources,
        ...snapshot.contextCodecs,
      ].map(({ instanceId }) => instanceId),
    );
    expect(instances.size).toBe(1);
    // Search and codec contributions do not render, so a render failure cannot disable them.
    registry.reportRenderFailure("tracedecay/workspace/background-consumers", new Error("x"));
    registry.reportRenderFailure("tracedecay/workspace/background-context", new Error("x"));
    expect(registry.getSnapshot().diagnostics).toEqual([]);
    registry.reportRenderFailure("tracedecay/workspace/file-relationships", new Error("x"));
    expect(registry.getSnapshot().views).toEqual([]);

    unregister();
    expect(cleaned).toBe(1);
    expect(registered(registry)).toEqual({
      panels: [],
      pages: [],
      views: [],
      searchSources: [],
      contextCodecs: [],
    });
    registry.register(feature, featureModule());
    const next = registry.getSnapshot().searchSources[0]?.instanceId;
    expect(next).not.toBe([...instances][0]);
    expect(registry.getSnapshot().views).toHaveLength(1);
    registry.dispose();
    expect(registered(registry).searchSources).toEqual([]);
  });

  it("keeps a screen's view registered after it fails, until its release goes", () => {
    const viewed = { ...feature, views: ["world"] as const };
    const World = () => null;
    const { uiPlugin } = featureModule();
    const module = { uiPlugin: { ...uiPlugin, views: { world: { Component: World } } } };
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: viewed }],
    });
    const views = () => registry.getSnapshot().screenViews;
    expect(views()).toEqual([]);
    const unregister = registry.register(viewed, module);
    const [first] = views();
    expect(first).toMatchObject({
      id: "tracedecay/workspace/world",
      releaseId: feature.releaseId,
      Component: World,
    });
    registry.reportRenderFailure("tracedecay/workspace/world", new Error("lost context"));
    registry.reportRenderFailure("tracedecay/workspace/agents", new Error("lost panel"));
    expect(views()).toEqual([first]);
    expect(registry.getSnapshot().diagnostics).toMatchObject([
      { contributionId: "tracedecay/workspace/world", stage: "render", message: "lost context" },
      { contributionId: "tracedecay/workspace/agents", stage: "render", message: "lost panel" },
    ]);
    expect(registered(registry).panels).toEqual(["tracedecay/workspace/agents"]);
    registry.retryRender("tracedecay/workspace/world");
    registry.retryRender("tracedecay/workspace/agents");
    expect(registry.getSnapshot().diagnostics).toEqual([]);

    unregister();
    registry.register(viewed, module);
    expect(views()[0]?.instanceId).not.toBe(first?.instanceId);
    registry.dispose();
    expect(views()).toEqual([]);
  });

  it("leaves nothing registered when a declared handler is missing", () => {
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: feature }],
    });
    let cleaned = 0;
    const module = featureModule(() => cleaned++);
    const broken = {
      uiPlugin: {
        ...module.uiPlugin,
        contributions: module.uiPlugin.contributions.map((entry) =>
          entry.kind === "search.source" ? { ...entry, search: undefined } : entry,
        ),
      },
    };
    expect(() => registry.register(feature, broken)).toThrow("search function");
    expect(cleaned).toBe(0);
    expect(registered(registry).panels).toEqual([]);
    expect(registry.getSnapshot().diagnostics).toMatchObject([
      { pluginId: feature.pluginId, stage: "activation" },
    ]);
    registry.dispose();
  });
});

it("restricts composer preparation to admitted, ordered, field-owned implementations", () => {
  const candidate = release();
  const selected = projectFeatureUiRelease({
    ...candidate,
    contributions: [
      {
        kind: "composer.intent.prepare",
        localId: "mode",
        fields: ["dispatchMode"],
        order: 0,
        after: ["example/action/text"],
      },
      {
        kind: "composer.intent.prepare",
        localId: "text",
        fields: ["text"],
        order: 1,
        required: true,
      },
    ],
  });
  if (!selected) throw new Error("Missing composer release");
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: selected }],
  });
  const source = intent();
  expect(registry.prepare(source)).toMatchObject({
    decision: "reject",
    contributionId: "example/action/text",
  });
  expect(registry.prepare(source, () => false)).toMatchObject({
    decision: "allow",
    intent: source,
  });
  const start = (prepare: (value: ComposerIntent) => unknown) =>
    registry.register(selected, {
      uiPlugin: {
        ...selected,
        target: "web",
        contributions: [
          {
            kind: "composer.intent.prepare",
            localId: "text",
            prepare: () => ({ text: "Changed" }),
          },
          { kind: "composer.intent.prepare", localId: "mode", prepare },
        ],
      },
    });
  const remove = start((value) => {
    expect(value.snapshot.text).toBe("Changed");
    expect(Object.isFrozen(value.snapshot)).toBe(true);
    return { dispatchMode: "steer" };
  });
  const prepared = registry.prepare(source);
  expect(prepared).toMatchObject({
    decision: "allow",
    intent: { snapshot: { text: "Changed", attachmentCount: 1 }, dispatchMode: "steer" },
  });
  expect(source.snapshot.text).toBe("Draft text");
  remove();
  if (prepared.decision !== "allow") throw new Error(prepared.message);
  expect(prepared.isCurrent()).toBe(false);

  const removeUndeclared = start(() => ({ text: "undeclared" }));
  expect(registry.prepare(source)).toMatchObject({
    decision: "reject",
    contributionId: "example/action/mode",
  });
  const pending = { ...source, submissionTarget: "pending-user-input" as const };
  expect(registry.prepare(pending)).toMatchObject({ decision: "allow", intent: pending });
  removeUndeclared();

  const removeAsync = start(() => Promise.reject(new Error("asynchronous patch")));
  expect(registry.prepare(source)).toMatchObject({
    decision: "reject",
    contributionId: "example/action/mode",
  });
  removeAsync();
  registry.dispose();
});

describe("selected browser origin rules", () => {
  it("requires canonical origins and enforces the rule and distribution limits", () => {
    const origin = (rule: number, index: number) => `https://origin-${rule}-${index}.example`;
    const rule = (id: number, size: number) =>
      ({
        localId: `deny-${id}`,
        kind: "browser.navigation.deny",
        order: 0,
        origins: [
          origin(id, 0),
          ...Array.from({ length: size - 1 }, (_, index) => origin(id, index + 1)),
        ],
      }) satisfies BrowserUiPluginRelease["contributions"][number];
    const create = (...contributions: BrowserUiPluginRelease["contributions"]) =>
      createComposerUiRegistry({
        format: 1,
        plugins: [{ enabled: true, release: { ...release(), contributions } }],
      });

    const maximum = Array.from({ length: 15 }, (_, index) => rule(index + 1, 64));
    const registry = create(rule(0, 64), ...maximum);
    expect(registry.deniesPreviewNavigation(origin(15, 63) + "/page")).toBe(true);
    expect(() => create(rule(0, 64), ...maximum, rule(16, 1))).toThrow("origin limit");
    expect(() => create(rule(0, 65))).toThrow(/64/);
    expect(() => create({ ...rule(0, 1), origins: ["https://blocked.example/path"] })).toThrow(
      "canonical HTTP(S) origin",
    );

    const allowed = "https://allowed.example/page";
    expect(registry.deniesPreviewNavigation(allowed)).toBe(false);
    registry.dispose();
    expect(registry.deniesPreviewNavigation(allowed)).toBe(true);
  });
});
