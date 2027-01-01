import { describe, expect, it } from "@rstest/core";
import { pluginRuntimeContributions } from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes.ts";
import { filePreviewActionEntries } from "./filePreviewActionEntries.ts";

const threadRef = { environmentId: "env-1", threadId: "thread-1" } as unknown as ScopedThreadRef;

const contributions = (...declared: ReadonlyArray<Record<string, unknown>>) =>
  pluginRuntimeContributions({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: 1,
          pluginId: "tracedecay/workspace",
          releaseId: "7",
          hostApiVersion: "1",
          reactVersion: "19.3.0",
          effectVersion: "4.0.0",
          contributions: declared,
          artifacts: {
            web: {
              entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
              expose: "./ui",
            },
          },
        },
      },
    ],
  });

const entries = (...declared: ReadonlyArray<Record<string, unknown>>) =>
  filePreviewActionEntries({
    contributions: contributions(...declared),
    threadRef,
    path: "src/a.ts",
    line: 4,
    titleOf: (pluginId) => (pluginId === "tracedecay/workspace" ? "TraceDecay" : undefined),
    composedTitle: "File actions",
  });

describe("file preview action entries", () => {
  it("opens a file.preview.actions contribution on the route that places its hosted kind", () => {
    expect(
      entries({
        localId: "relationships",
        kind: "view.contribution",
        surface: "file.preview.actions",
        order: 0,
      }),
    ).toEqual([
      {
        id: "file-action:tracedecay/workspace/relationships",
        title: "TraceDecay",
        kind: "view.contribution:file.preview.actions",
        route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview.actions"],
        params: {
          environmentId: "env-1",
          threadId: "thread-1",
          path: "src/a.ts",
          line: 4,
          view: "file.preview.actions",
          contributionId: "tracedecay/workspace/relationships",
          pluginId: "tracedecay/workspace",
          releaseId: "7",
          contributionTitle: "TraceDecay",
        },
      },
    ]);
  });

  it("opens a file.preview contribution on the route that places its hosted kind", () => {
    expect(
      entries({
        localId: "relationships",
        kind: "view.contribution",
        surface: "file.preview",
        order: 0,
      }),
    ).toEqual([
      {
        id: "file-action:tracedecay/workspace/relationships",
        title: "TraceDecay",
        kind: "view.contribution:file.preview",
        route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview"],
        params: {
          environmentId: "env-1",
          threadId: "thread-1",
          path: "src/a.ts",
          line: 4,
          view: "file.preview",
          contributionId: "tracedecay/workspace/relationships",
          pluginId: "tracedecay/workspace",
          releaseId: "7",
          contributionTitle: "TraceDecay",
        },
      },
    ]);
  });

  it("offers no entry for a view the runtime does not host as a file contribution", () => {
    expect(
      entries(
        // A view wrapping the file preview composes the preview itself, never an entry.
        { localId: "wrap", kind: "view.decorator", surface: "file.preview", order: 0 },
        { localId: "strip", kind: "view.contribution", surface: "thread.linked-items", order: 1 },
        { localId: "page", kind: "navigation.page", title: "Page", order: 2 },
      ),
    ).toEqual([]);
  });

  it("adds one composed entry beside each action while a view wraps or replaces them", () => {
    for (const kind of ["view.decorator", "view.replacement"])
      expect(
        entries(
          {
            localId: "relationships",
            kind: "view.contribution",
            surface: "file.preview.actions",
            order: 0,
          },
          { localId: "frame", kind, surface: "file.preview.actions", order: 1 },
          { localId: "lens", kind: "view.contribution", surface: "file.preview", order: 2 },
        ).map(({ id, kind, route, params }) => ({ id, kind, route, params })),
      ).toEqual([
        {
          id: "file-action:file.preview.actions",
          kind: "view.decorator:file.preview.actions",
          route: PLUGIN_RUNTIME_ROUTES["view.decorator:file.preview.actions"],
          params: {
            environmentId: "env-1",
            threadId: "thread-1",
            path: "src/a.ts",
            line: 4,
            view: "file.preview.actions",
            composed: true,
            contributionTitle: "File actions",
          },
        },
        // Each action still opens on its own, in case the composed page refuses to draw.
        expect.objectContaining({ id: "file-action:tracedecay/workspace/relationships" }),
        expect.objectContaining({ id: "file-action:tracedecay/workspace/lens" }),
      ]);
  });

  it("keeps each action reachable when only an unselected or stale replacement wraps them", () => {
    // The runtime page draws a replacement only when it is selected and its release still runs;
    // this list cannot tell, so the action must not depend on the composed page drawing.
    const listed = entries(
      {
        localId: "relationships",
        kind: "view.contribution",
        surface: "file.preview.actions",
        order: 0,
      },
      { localId: "swap", kind: "view.replacement", surface: "file.preview.actions", order: 1 },
    );
    expect(listed.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: "file-action:file.preview.actions", kind: "view.decorator:file.preview.actions" },
      {
        id: "file-action:tracedecay/workspace/relationships",
        kind: "view.contribution:file.preview.actions",
      },
    ]);
  });
});
