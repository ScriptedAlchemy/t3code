import { describe, expect, it } from "@rstest/core";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import type { PluginRuntimeContribution } from "./contributions.ts";
import { filePreviewComposition } from "./filePreview.ts";
import type { FilePreviewActionsFile } from "./filePreviewActions.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { FILE_PREVIEW_ACTIONS_MAX_BYTES, type PluginRuntimeInbound } from "./protocol.ts";

const { hostApiVersion } = featureHostCompatibility;
const scope = { environmentId: "env", projectId: "project", threadId: "thread" };
const config = {
  environment: { environmentId: "env" },
  featurePlugins: [
    { pluginId: "acme/lens", releaseId: "r1", hostApiVersion, available: true, generation: "g1" },
  ],
} as never;
const grants = { authenticated: true, scopes: ["orchestration:read", "filesystem:read"] } as never;
const view = (
  viewKind: NonNullable<PluginRuntimeContribution["viewKind"]>,
  overrides: { readonly releaseId?: string } = {},
): PluginRuntimeContribution => ({
  id: `acme/lens/${viewKind}`,
  pluginId: "acme/lens",
  releaseId: "r1",
  surface: "view",
  view: "file.preview",
  viewKind,
  title: "lens",
  order: 0,
  ...overrides,
});
const file = (overrides: Partial<FilePreviewActionsFile> = {}): FilePreviewActionsFile => ({
  relativePath: "src/lib.ts",
  contents: "export function load() {}\n",
  byteLength: 26,
  truncated: false,
  ...overrides,
});
const compose = (overrides: Partial<Parameters<typeof filePreviewComposition>[0]> = {}) =>
  filePreviewComposition({
    config,
    scope,
    contributions: [view("view.decorator"), view("view.contribution")],
    file: file(),
    initialLine: 3,
    session: grants,
    feature: null,
    canQuote: true,
    ...overrides,
  });

describe("file preview composition", () => {
  it("mounts the running release's decorators and replacement over the whole file, never its contributions", () => {
    const composed = compose({
      contributions: [view("view.decorator"), view("view.replacement"), view("view.contribution")],
    });
    expect(composed).toMatchObject({
      status: "composed",
      mount: {
        surface: "file.preview",
        scope,
        data: { path: "src/lib.ts", text: "export function load() {}\n", initialLine: 3 },
        views: [
          { contributionId: "acme/lens/view.decorator", pluginId: "acme/lens", releaseId: "r1" },
          { contributionId: "acme/lens/view.replacement", pluginId: "acme/lens", releaseId: "r1" },
        ],
      },
    });
    const key = (initialLine: number | null) =>
      (compose({ initialLine }) as Extract<typeof composed, { status: "composed" }>).key;
    expect(key(7)).not.toBe(key(3));
    expect(key(3)).toBe(key(3));
  });

  it.each([
    ["no decorator or replacement", { contributions: [view("view.contribution")] }],
    ["another release", { contributions: [view("view.decorator", { releaseId: "r0" })] }],
    [
      "no file grant",
      { session: { authenticated: true, permissions: ["orchestration:read"] } as never },
    ],
    [
      "no thread grant",
      { session: { authenticated: true, permissions: ["filesystem:read"] } as never },
    ],
    ["a partial read", { file: file({ truncated: true }) }],
    [
      "a file over the mount limit",
      { file: file({ byteLength: FILE_PREVIEW_ACTIONS_MAX_BYTES + 1 }) },
    ],
    ["a read-only link", { file: file({ readOnly: true }) }],
    ["a path outside the checkout", { file: file({ relativePath: "../secret" }) }],
    ["no thread", { scope: null }],
  ] as const)("keeps the native preview for %s", (_case, overrides) => {
    expect(compose(overrides)).toEqual({ status: "native" });
  });

  it("lets the page read only for the releases it lists", async () => {
    const composed = compose({
      feature: {
        owner: scope,
        plugins: [],
      } as never,
    });
    if (composed.status !== "composed") throw new Error("expected a composed preview");
    const sent: PluginRuntimeInbound[] = [];
    const host = createPluginRuntimeHost({
      mount: composed.mount,
      theme: "light",
      locale: "en",
      handlers: () => ({ "feature.invoke": async () => ({ ok: true }) }),
      send: (message) => sent.push(message),
      onState: () => {},
    });
    const invoke = (id: number, pluginId: string) =>
      host.receive(
        JSON.stringify({
          _tag: "request",
          id,
          method: "feature.invoke",
          params: {
            identity: { pluginId, releaseId: "r1", hostApiVersion },
            operation: { localId: "read", version: "1", scope: "thread", access: "read" },
            input: null,
            scope,
            deadlineMs: 1000,
          },
        }),
      );
    invoke(0, "acme/lens");
    invoke(1, "acme/other");
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([
      { _tag: "response", id: 1, result: { ok: false, code: "forbidden" } },
      { _tag: "response", id: 0, result: { ok: true } },
    ]);
  });

  it("hands the client only the quoted lines of the text it sent, and only where it quotes", () => {
    const quoted = (canQuote: boolean, ranges: ReadonlyArray<readonly [number, number]>) => {
      const composed = compose({
        canQuote,
        file: file({ contents: "one\r\ntwo\nthree\n", byteLength: 15 }),
      });
      if (composed.status !== "composed") throw new Error("expected a composed preview");
      const received: unknown[] = [];
      const host = createPluginRuntimeHost({
        mount: composed.mount,
        theme: "light",
        locale: "en",
        handlers: () => ({}),
        send: () => {},
        onState: () => {},
        onQuote: (range) => received.push(range),
      });
      for (const [startLine, endLine] of ranges)
        host.receive(JSON.stringify({ _tag: "quote", startLine, endLine }));
      return received;
    };
    expect(
      quoted(true, [
        [2, 3],
        [1, 1],
        [3, 2],
        [0, 1],
        [1, 5],
        [3, 4],
      ]),
    ).toEqual([
      { startLine: 2, endLine: 3 },
      { startLine: 1, endLine: 1 },
    ]);
    expect(quoted(false, [[1, 2]])).toEqual([]);
  });
});
