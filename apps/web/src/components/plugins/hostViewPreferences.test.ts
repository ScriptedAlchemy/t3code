import {
  UiViewPreferencesProvider,
  UiViewSurface,
  type UiViewCompositionProps,
  type UiViewProps,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { BrowserUiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it } from "@rstest/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createLocalViewPreferences } from "./hostViewPreferences";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const release = (pluginId: string): BrowserUiPluginRelease => ({
  format: 1,
  pluginId,
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { kind: "view.decorator", surface: "thread.linked-items", localId: "wrap", order: 0 },
    { kind: "view.contribution", surface: "thread.linked-items", localId: "note", order: 1 },
  ],
  artifacts: { web: { entry: `/plugins/${pluginId}/mf-manifest.json`, expose: "./ui" } },
});

/** Each view shows its plugin and what that plugin saved under "who". */
const moduleFor = (selected: BrowserUiPluginRelease) => ({
  uiPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web" as const,
    contributions: [
      {
        kind: "view.decorator" as const,
        surface: "thread.linked-items" as const,
        localId: "wrap",
        Component: (props: UiViewCompositionProps<"thread.linked-items">) =>
          createElement(
            "i",
            null,
            `${selected.pluginId}=${String(props.preferences?.get("who"))}`,
            createElement(props.Original),
          ),
      },
      {
        kind: "view.contribution" as const,
        surface: "thread.linked-items" as const,
        localId: "note",
        Component: (props: UiViewProps<"thread.linked-items">) =>
          createElement("u", null, `${selected.pluginId}=${String(props.preferences?.get("who"))}`),
      },
    ],
  },
});

describe("host view preferences", () => {
  it("keeps each environment's and plugin's choices apart in this browser", () => {
    const storage = memoryStorage();
    const source = createLocalViewPreferences(storage);
    const scope = { environmentId: "env", projectId: "p", threadId: "t" };
    source("a/one", scope)!.set("sort", "title");
    source("a/one", { ...scope, environmentId: "other" })!.set("sort", "repository");
    expect(source("a/one", scope)!.get("sort")).toBe("title");
    expect(source("a/two", scope)!.get("sort")).toBeUndefined();
    expect(source("a/one", { ...scope, environmentId: "other" })!.get("sort")).toBe("repository");
    // A plugin view outside an environment keeps nothing.
    expect(source("a/one", { environmentId: null })).toBeUndefined();
    // A refused value is dropped, and removing the last key leaves nothing stored.
    source("a/one", scope)!.set("big", "x".repeat(40_000));
    expect(source("a/one", scope)!.get("big")).toBeUndefined();
    source("a/one", { ...scope, environmentId: "other" })!.set("sort", undefined);
    expect(storage.values.size).toBe(1);
  });

  it("gives each plugin's views only that plugin's preferences", () => {
    const one = release("a/one");
    const two = release("a/two");
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [one, two].map((entry) => ({ enabled: true, release: entry })),
    });
    registry.register(one, moduleFor(one));
    registry.register(two, moduleFor(two));
    const asked: string[] = [];
    const html = renderToStaticMarkup(
      createElement(
        UiViewPreferencesProvider,
        {
          value: (pluginId) => {
            asked.push(pluginId);
            return { get: () => `saved-by-${pluginId}`, set: () => {} };
          },
        },
        createElement(
          UiViewSurface,
          {
            registry,
            surface: "thread.linked-items",
            scope: { environmentId: "env", projectId: "p", threadId: "t" },
            data: { items: [] },
            allowView: () => true,
          },
          createElement("b", null, "host"),
        ),
      ),
    );
    expect(html).toContain("a/one=saved-by-a/one");
    expect(html).toContain("a/two=saved-by-a/two");
    expect(html).not.toContain("a/one=saved-by-a/two");
    expect(html).not.toContain("a/two=saved-by-a/one");
    expect(new Set(asked)).toEqual(new Set(["a/one", "a/two"]));
    // With no host source, views get no preferences and keep working.
    const bare = renderToStaticMarkup(
      createElement(UiViewSurface, {
        registry,
        surface: "thread.linked-items",
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
        data: { items: [] },
        allowView: () => true,
      }),
    );
    expect(bare).toContain("a/one=undefined");
  });
});
