import { describe, expect, it } from "@rstest/core";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { createPluginRuntimeClient } from "./client.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureInvokeParams } from "./featureBridge.ts";
import {
  composesFilePreviewActions,
  FILE_PREVIEW_ACTIONS_MAX_VIEWS,
  filePreviewActionsComposedScreen,
  filePreviewActionsHandlers,
  filePreviewActionsScreen,
  type FilePreviewActionsFile,
} from "./filePreviewActions.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  decodePluginRuntimeInbound,
  FILE_PREVIEW_ACTIONS_MAX_BYTES,
  pluginRuntimeDelivery,
  type FilePreviewActionsComposedMount,
  type FilePreviewActionsMount,
  type PluginRuntimeInbound,
} from "./protocol.ts";

const { hostApiVersion } = featureHostCompatibility;
const scope = { environmentId: "env", projectId: "project", threadId: "thread" };
const contribution = {
  id: "tracedecay/workspace/file-relationships",
  pluginId: "tracedecay/workspace",
  releaseId: "r1",
};
/** TraceDecay's thread read behind its callers and tests view. */
const codeQuery = { localId: "code-query", version: "1", scope: "thread", access: "read" } as const;
const plugin = (overrides: Record<string, unknown> = {}) => ({
  pluginId: "tracedecay/workspace",
  releaseId: "r1",
  hostApiVersion,
  available: true,
  generation: "g1",
  operations: [codeQuery],
  ...overrides,
});
const configWith = (...plugins: ReadonlyArray<Record<string, unknown>>) =>
  ({ environment: { environmentId: "env" }, featurePlugins: plugins }) as never;
const config = configWith(plugin(), { ...plugin(), pluginId: "t3/other" });
const grants = { authenticated: true, scopes: ["orchestration:read", "filesystem:read"] } as never;
const file = (overrides: Partial<FilePreviewActionsFile> = {}): FilePreviewActionsFile => ({
  relativePath: "src/lib.ts",
  contents: "export function load() {}\n",
  byteLength: 26,
  truncated: false,
  sourceIdentity: { checkoutDigest: "c".repeat(64), sha256: "a".repeat(64) },
  ...overrides,
});
const screen = (overrides: Partial<Parameters<typeof filePreviewActionsScreen>[0]> = {}) =>
  filePreviewActionsScreen({
    view: "file.preview.actions",
    config,
    scope,
    contribution,
    read: { status: "read", file: file() },
    initialLine: 4,
    session: grants,
    ...overrides,
  });
const mounted = (state: ReturnType<typeof filePreviewActionsScreen>) => {
  if (state.status !== "mounted") throw new Error(`expected a mount, got ${state.status}`);
  return state;
};

const params = (overrides: Partial<FeatureInvokeParams> = {}): FeatureInvokeParams =>
  ({
    identity: { pluginId: "tracedecay/workspace", releaseId: "r1", hostApiVersion },
    operation: codeQuery,
    input: { operation: "symbols", filePath: "src/lib.ts" },
    scope,
    deadlineMs: 20_000,
    ...overrides,
  }) as FeatureInvokeParams;

/** The real page client and host, joined through the script the native view injects. */
function connect(
  mount: FilePreviewActionsMount | FilePreviewActionsComposedMount,
  feature: () => FilePreviewActionsMount["feature"],
) {
  const reads: Array<{ params: FeatureInvokeParams; generation: string }> = [];
  const updates: PluginRuntimeInbound[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      filePreviewActionsHandlers({
        feature: () => feature() ?? null,
        invoke: async (invoked, generation) => {
          reads.push({ params: invoked, generation });
          return { ok: true, value: { nodes: [] } };
        },
      }),
    send: (message) => {
      if (message._tag === "update") updates.push(message);
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onArrangement: () => updates.push({ _tag: "update", data: { items: [] } }),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { host, client, reads, updates };
}

describe("file preview actions", () => {
  it("mounts the chosen contribution from the release it was listed from", () => {
    const { mount, key } = mounted(screen());
    expect(mount.selection).toEqual({
      contributionId: "tracedecay/workspace/file-relationships",
      pluginId: "tracedecay/workspace",
      releaseId: "r1",
    });
    expect(mount.data).toEqual({
      path: "src/lib.ts",
      text: "export function load() {}\n",
      initialLine: 4,
      workspaceRevision: "c".repeat(64),
    });
    // The page sees only the selected plugin's declarations.
    expect(mount.feature?.config.featurePlugins.map(({ pluginId }) => pluginId)).toEqual([
      "tracedecay/workspace",
    ]);
    expect(mount.feature?.owner).toEqual(scope);
    expect(key).not.toEqual(
      mounted(
        screen({
          read: {
            status: "read",
            file: file({
              sourceIdentity: { checkoutDigest: "c".repeat(64), sha256: "b".repeat(64) },
            }),
          },
        }),
      ).key,
    );
  });

  it("opens a file preview contribution over the same read, as its own page", () => {
    const actions = mounted(screen());
    const preview = mounted(screen({ view: "file.preview" }));
    expect(actions.mount.view).toBe("file.preview.actions");
    expect(preview.mount.view).toBe("file.preview");
    // The same admission, scope and file reach either view; only the view and its page differ.
    expect({ ...preview.mount, view: "file.preview.actions" }).toEqual(actions.mount);
    expect(preview.key).not.toEqual(actions.key);
  });

  it("never opens a contribution under another release or a release that stopped", () => {
    for (const running of [
      configWith(plugin({ releaseId: "r2" })),
      configWith(plugin({ available: false })),
      configWith(plugin({ hostApiVersion: "0" })),
      configWith(plugin(), plugin()),
      configWith(),
      null,
    ])
      expect(screen({ config: running }).status).toBe("not-running");
  });

  it("waits for the screen's own read and reports a failed one", () => {
    expect(screen({ read: { status: "reading" } })).toEqual({ status: "loading" });
    expect(screen({ read: { status: "failed", message: "Gone" } })).toEqual({
      status: "failed",
      message: "Gone",
    });
    expect(screen({ scope: null })).toEqual({ status: "loading" });
  });

  it("refuses a file too large for one mount whole, never shortened", () => {
    const limit = FILE_PREVIEW_ACTIONS_MAX_BYTES;
    const tooLarge = (overrides: Partial<FilePreviewActionsFile>) =>
      screen({ read: { status: "read", file: file(overrides) } });
    // The server read only the first part of a larger file.
    expect(tooLarge({ truncated: true, byteLength: 4 * 1024 * 1024 })).toEqual({
      status: "too-large",
      byteLength: 4 * 1024 * 1024,
      limit,
    });
    expect(tooLarge({ contents: "x", byteLength: limit + 1 })).toEqual({
      status: "too-large",
      byteLength: limit + 1,
      limit,
    });
    // Fewer characters than the limit can still be more bytes than it.
    const wide = "é".repeat(limit / 2 + 1);
    expect(tooLarge({ contents: wide, byteLength: 0 }).status).toBe("too-large");
    for (const relativePath of ["/etc/passwd", "../a.ts", "src//a.ts", "C:/a.ts", "a\\b"])
      expect(tooLarge({ relativePath }).status).toBe("unavailable");
    expect(tooLarge({ exists: false }).status).toBe("unavailable");
    expect(tooLarge({ readOnly: true }).status).toBe("unavailable");
    // The largest file it does open still fits one message when every character is escaped.
    const largest = mounted(
      screen({
        read: {
          status: "read",
          file: file({ contents: "\u0001".repeat(limit), byteLength: limit }),
        },
      }),
    );
    const script = pluginRuntimeDelivery({
      _tag: "mount",
      mount: largest.mount,
      theme: "dark",
      locale: "en",
    });
    const raw = JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!) as string;
    expect(decodePluginRuntimeInbound(raw)).not.toBeNull();
  });

  it("runs TraceDecay's code query through the production bridge and refuses what the thread may not read", async () => {
    let feature = mounted(screen()).mount.feature;
    const { mount } = mounted(screen());
    const { client, reads, host, updates } = connect(mount, () => feature);

    expect(await client.request("feature.invoke", params())).toEqual({
      ok: true,
      value: { nodes: [] },
    });
    expect(reads).toEqual([{ params: params(), generation: "g1" }]);

    // Another thread, even in the same project, is not this file's owner.
    expect(
      await client.request(
        "feature.invoke",
        params({ scope: { ...scope, threadId: "other" } as never }),
      ),
    ).toEqual({ ok: false, code: "invalid-scope", retryable: false });
    // A session without read access is refused before the server is asked.
    feature = mounted(screen({ session: { authenticated: true, scopes: [] } as never })).mount
      .feature;
    expect(await client.request("feature.invoke", params())).toEqual({
      ok: false,
      code: "forbidden",
      retryable: false,
    });
    // A release reloaded after the page opened refuses the old page's reads.
    const opened = mounted(screen()).mount.feature!;
    feature = {
      ...opened,
      config: { ...opened.config, featurePlugins: [plugin({ releaseId: "r2" })] as never },
    };
    expect(await client.request("feature.invoke", params())).toEqual({
      ok: false,
      code: "incompatible",
      retryable: false,
    });
    expect(reads).toHaveLength(1);

    // File actions take no linked-items rows and arrange nothing of the host's.
    host.update({ items: [] });
    client.post({ _tag: "arrangement", arrangement: { hiddenIds: ["x"] } });
    expect(updates).toEqual([]);
  });

  it("refuses every read when the host gave the page no feature context", async () => {
    const { mount } = mounted(screen({ config: configWith(plugin()) }));
    const { feature: _omitted, ...withoutFeature } = mount;
    const { client, reads } = connect(withoutFeature, () => undefined);
    expect(await client.request("feature.invoke", params())).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(reads).toEqual([]);
  });

  describe("composed with views that decorate or replace them", () => {
    const view = (
      pluginId: string,
      viewKind: NonNullable<PluginRuntimeContribution["viewKind"]>,
      localId: string,
    ): PluginRuntimeContribution => ({
      id: `${pluginId}/${localId}`,
      pluginId,
      releaseId: "r1",
      surface: "view",
      view: "file.preview.actions",
      viewKind,
      title: localId,
      order: 0,
    });
    const relationships = view("tracedecay/workspace", "view.contribution", "file-relationships");
    const frame = view("t3/other", "view.decorator", "frame");
    const composed = (
      overrides: Partial<Parameters<typeof filePreviewActionsComposedScreen>[0]> = {},
    ) =>
      filePreviewActionsComposedScreen({
        config,
        scope,
        contributions: [relationships, frame],
        read: { status: "read", file: file() },
        initialLine: 4,
        session: grants,
        ...overrides,
      });
    const composedMount = (state: ReturnType<typeof filePreviewActionsComposedScreen>) => {
      if (state.status !== "mounted") throw new Error(`expected a mount, got ${state.status}`);
      return state;
    };

    it("composes only when a running view decorates or replaces the actions", () => {
      expect(composesFilePreviewActions([relationships])).toBe(false);
      expect(composesFilePreviewActions([relationships, frame])).toBe(true);
      expect(
        composesFilePreviewActions([
          view("t3/other", "view.replacement", "own-actions"),
          // A view wrapping the file preview is the preview's, not its actions'.
          { ...view("t3/other", "view.decorator", "x"), view: "file.preview" },
        ]),
      ).toBe(true);
      expect(composed({ contributions: [relationships] }).status).toBe("not-running");
      // The decorator's release stopped: its actions open one at a time again.
      expect(composed({ config: configWith(plugin()) }).status).toBe("not-running");
    });

    it("mounts every running action view in one page with only their plugins' reads", () => {
      const stopped = view("gone/plugin", "view.contribution", "stale");
      const { mount, key } = composedMount(
        composed({ contributions: [relationships, frame, stopped] }),
      );
      expect(mount).toMatchObject({
        surface: "file.preview.actions",
        view: "file.preview.actions",
        scope,
        data: {
          path: "src/lib.ts",
          text: "export function load() {}\n",
          initialLine: 4,
          workspaceRevision: "c".repeat(64),
        },
        views: [
          { contributionId: relationships.id, pluginId: "tracedecay/workspace", releaseId: "r1" },
          { contributionId: frame.id, pluginId: "t3/other", releaseId: "r1" },
        ],
      });
      expect(mount.feature?.config.featurePlugins.map(({ pluginId }) => pluginId)).toEqual([
        "tracedecay/workspace",
        "t3/other",
      ]);
      expect(mount.feature?.canOperate).toBe(false);
      const changed = file({
        sourceIdentity: { checkoutDigest: "c".repeat(64), sha256: "b".repeat(64) },
      });
      expect(composedMount(composed({ read: { status: "read", file: changed } })).key).not.toBe(
        key,
      );
    });

    it("opens up to the mount's view limit, and reports more instead of mounting a page that cannot load", () => {
      const frames = (count: number) =>
        Array.from({ length: count }, (_, index) =>
          view("t3/other", "view.decorator", `f${index}`),
        );
      const full = composedMount(
        composed({ contributions: [relationships, ...frames(FILE_PREVIEW_ACTIONS_MAX_VIEWS - 1)] }),
      );
      expect(full.mount.views).toHaveLength(FILE_PREVIEW_ACTIONS_MAX_VIEWS);
      // However many views, the page reads only as the plugins those views belong to.
      expect(full.mount.feature?.config.featurePlugins.map(({ pluginId }) => pluginId)).toEqual([
        "tracedecay/workspace",
        "t3/other",
      ]);
      expect(
        composed({ contributions: [relationships, ...frames(FILE_PREVIEW_ACTIONS_MAX_VIEWS)] }),
      ).toEqual({
        status: "too-many-views",
        count: FILE_PREVIEW_ACTIONS_MAX_VIEWS + 1,
        limit: FILE_PREVIEW_ACTIONS_MAX_VIEWS,
      });
    });

    it("waits for its own read and refuses a file too large or outside the checkout", () => {
      expect(composed({ read: { status: "reading" } })).toEqual({ status: "loading" });
      expect(composed({ scope: null })).toEqual({ status: "loading" });
      expect(composed({ read: { status: "failed", message: "Gone" } })).toEqual({
        status: "failed",
        message: "Gone",
      });
      expect(composed({ read: { status: "read", file: file({ truncated: true }) } }).status).toBe(
        "too-large",
      );
      expect(
        composed({ read: { status: "read", file: file({ relativePath: "../x.ts" }) } }).status,
      ).toBe("unavailable");
    });

    it("reads only as a listed release through the production bridge", async () => {
      const onlyFrame = composedMount(composed({ contributions: [frame] })).mount;
      const { client, reads } = connect(onlyFrame, () => onlyFrame.feature);
      // TraceDecay has no view on this page, so the page may not read as it.
      expect(await client.request("feature.invoke", params())).toMatchObject({ ok: false });
      expect(reads).toEqual([]);

      const both = composedMount(composed()).mount;
      const joined = connect(both, () => both.feature);
      expect(await joined.client.request("feature.invoke", params())).toEqual({
        ok: true,
        value: { nodes: [] },
      });
      expect(joined.reads).toHaveLength(1);
    });
  });
});
