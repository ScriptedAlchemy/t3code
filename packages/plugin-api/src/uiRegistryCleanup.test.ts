import { describe, expect, it, rs } from "@rstest/core";

import type { UiPlugin } from "./ui.ts";
import { createComposerUiRegistry, type ComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";

const release: UiPluginRelease = {
  format: 1,
  pluginId: "example/panel",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [{ localId: "panel", kind: "toolbar", order: 0 }],
  artifacts: { web: { entry: "/plugins/panel/mf-manifest.json", expose: "./ui" } },
};

const pluginModule = (activate?: UiPlugin["activate"]) => ({
  uiPlugin: {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    target: "web" as const,
    contributions: [{ localId: "panel", kind: "toolbar" as const, Component: () => null }],
    ...(activate && { activate }),
  },
});

const create = () => createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });

const listed = (registry: ComposerUiRegistry) =>
  registry.getSnapshot().toolbar.map((entry) => entry.id);

describe("registry removal during plugin cleanup", () => {
  it.each([
    ["unregister", (_registry: ComposerUiRegistry, unregister: () => void) => unregister()],
    [
      "markUnavailable",
      (registry: ComposerUiRegistry) => registry.markUnavailable(release.pluginId, "gone"),
    ],
    ["dispose", (registry: ComposerUiRegistry) => registry.dispose()],
  ] as const)("publishes the removal before cleanup runs on %s", (_name, remove) => {
    const registry = create();
    const observer = rs.fn(() => {
      throw new Error("listener failed");
    });
    registry.subscribe(observer);
    const seenDuringCleanup: string[][] = [];
    const notifiedBeforeCleanup: string[][] = [];
    registry.subscribe(() => notifiedBeforeCleanup.push(listed(registry)));
    const unregister = registry.register(
      release,
      pluginModule((onCleanup) => onCleanup(() => seenDuringCleanup.push(listed(registry)))),
    );
    expect(listed(registry)).toEqual(["example/panel/panel"]);
    expect(seenDuringCleanup).toEqual([]);
    expect(notifiedBeforeCleanup).toEqual([["example/panel/panel"]]);
    notifiedBeforeCleanup.length = 0;

    remove(registry, unregister);

    unregister();
    expect(observer).toHaveBeenCalledTimes(2);
    expect(seenDuringCleanup).toEqual([[]]);
    expect(notifiedBeforeCleanup[0]).toEqual([]);
    expect(listed(registry)).toEqual([]);
  });

  it("cleans up an activation that disposes the registry before returning", () => {
    const registry = create();
    const cleanup = rs.fn();
    expect(() =>
      registry.register(
        release,
        pluginModule((onCleanup) => {
          onCleanup(cleanup);
          registry.dispose();
        }),
      ),
    ).toThrow(/disposed/);

    expect(registry.getSnapshot()).toMatchObject({ disposed: true, toolbar: [] });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("records a cleanup failure for the removed registration and publishes it", () => {
    const registry = create();
    const unregister = registry.register(
      release,
      pluginModule((onCleanup) =>
        onCleanup(() => {
          throw new Error("cleanup failed");
        }),
      ),
    );
    let notifications = 0;
    registry.subscribe(() => notifications++);

    unregister();

    expect(notifications).toBe(2);
    expect(registry.getSnapshot().diagnostics).toEqual([
      { pluginId: release.pluginId, stage: "cleanup", message: "cleanup failed" },
    ]);
  });

  it("does not attach an old cleanup failure to a registration made during cleanup", () => {
    const registry = create();
    let replacementUnregister: (() => void) | undefined;
    const unregister = registry.register(
      release,
      pluginModule((onCleanup) => {
        onCleanup(() => {
          throw new Error("old cleanup failed");
        });
        onCleanup(() => {
          replacementUnregister = registry.register(release, pluginModule());
        });
      }),
    );
    const before = registry.getSnapshot().toolbar[0];

    unregister();

    const after = registry.getSnapshot();
    expect(replacementUnregister).toBeTypeOf("function");
    expect(after.toolbar.map((entry) => entry.id)).toEqual(["example/panel/panel"]);
    expect(after.diagnostics).toEqual([]);
    expect(after.toolbar[0]).not.toBe(before);
  });

  it("clears a load failure when cleanup registers a replacement", () => {
    const registry = create();
    registry.register(
      release,
      pluginModule((onCleanup) =>
        onCleanup(() => {
          registry.register(release, pluginModule());
        }),
      ),
    );

    registry.markUnavailable(release.pluginId, new Error("load failed"));

    expect(listed(registry)).toEqual(["example/panel/panel"]);
    expect(registry.getSnapshot().diagnostics).toEqual([]);
  });

  it("keeps the load failure when nothing replaces the plugin", () => {
    const registry = create();
    registry.register(release, pluginModule());

    registry.markUnavailable(release.pluginId, new Error("load failed"));

    expect(listed(registry)).toEqual([]);
    expect(registry.getSnapshot().diagnostics).toEqual([
      { pluginId: release.pluginId, stage: "load", message: "load failed" },
    ]);
  });

  it("refuses registration from cleanup after dispose and reports the disposed snapshot first", () => {
    const registry = create();
    const errors: unknown[] = [];
    let disposedDuringCleanup: boolean | undefined;
    registry.register(
      release,
      pluginModule((onCleanup) =>
        onCleanup(() => {
          disposedDuringCleanup = registry.getSnapshot().disposed;
          try {
            registry.register(release, pluginModule());
          } catch (error) {
            errors.push(error);
          }
        }),
      ),
    );

    registry.dispose();

    expect(disposedDuringCleanup).toBe(true);
    expect(errors).toHaveLength(1);
    expect(listed(registry)).toEqual([]);
  });
});
