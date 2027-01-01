import type { ActivitySnapshot, WorkspaceResource } from "@t3tools/plugin-api/activity";
import { describe, expect, it } from "@rstest/core";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { derivePluginActivity } from "../state/pluginActivity.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { pluginRuntimeDelivery, type WorkspacePanelMount } from "./protocol.ts";
import {
  createWorkspacePanelMedia,
  WORKSPACE_IMAGE_MAX_BYTES,
  type WorkspacePanelMedia,
} from "./workspacePanelMedia.ts";
import { WORKSPACE_IMAGE_PART_BYTES } from "./workspacePanelProtocol.ts";
import {
  workspacePanelCapability,
  createVerifiedRevisionStore,
  workspacePanelHandlers,
  workspacePanelMount,
  workspaceResourceDestination,
  type WorkspacePanelAccess,
  type WorkspaceRevisionInput,
  type WorkspaceRevisionRead,
  type WorkspaceSourceRead,
  type WorkspaceResourceDestination,
} from "./workspacePanel.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const snapshot = (
  status: ActivitySnapshot["status"],
  entries: ActivitySnapshot["entries"] = [],
): ActivitySnapshot => ({
  scope,
  status,
  sequence: 1,
  actors: [
    { id: "a:t", label: "Thread", environmentId: "env", sourceThreadId: "t" },
    {
      id: "a:child",
      label: "Child",
      environmentId: "env",
      sourceThreadId: "child",
      parentId: "a:t",
    },
  ],
  entries,
  truncated: false,
});
const entry = (id: string, path: string): ActivitySnapshot["entries"][number] => ({
  id,
  itemId: id,
  actorId: "a:t",
  runId: null,
  kind: "file_change",
  title: path,
  status: "completed",
  updatedAt: `2026-12-31T00:00:0${id.length}.000Z`,
  targets: [{ kind: "file", environmentId: "env", threadId: "t", path }],
});
const follow = workspacePanelMount({
  contributionId: "t3/follow/pane",
  release: { pluginId: "t3/follow", releaseId: "1" },
  activity: snapshot("live"),
  canReadFiles: true,
  attach: { maxBytes: 4096 },
})!;
const access: WorkspacePanelAccess = {
  sourceThreadIds: ["t", "child"],
  canReadFiles: true,
  attach: { maxBytes: 4096 },
};
const file = (path: string, threadId = "t"): WorkspaceResource => ({
  kind: "file",
  environmentId: "env",
  threadId,
  path,
});

/** A real runtime client on a real host, as the WebView connects them. */
function connect(input: {
  readonly mount?: WorkspacePanelMount;
  readonly access?: () => WorkspacePanelAccess;
  readonly open?: (destination: WorkspaceResourceDestination) => boolean | Promise<boolean>;
  readonly isShown?: () => boolean;
  readonly readFile?: (
    path: string,
    signal: AbortSignal,
  ) => Promise<{ text: string; truncated: boolean } | null>;
  readonly attach?: (file: { readonly name: string; readonly body: string }) => boolean;
  readonly readSource?: (path: string) => Promise<WorkspaceSourceRead | null>;
  readonly readRevision?: (fields: WorkspaceRevisionInput) => Promise<WorkspaceRevisionRead | null>;
  readonly attachImage?: (image: { name: string; mimeType: string; bytes: Uint8Array }) => boolean;
  readonly media?: WorkspacePanelMedia;
  readonly readActivity?: Parameters<typeof workspacePanelHandlers>[0]["readActivity"];
}) {
  const mount = input.mount ?? follow;
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      workspacePanelHandlers({
        mount,
        access: input.access ?? (() => access),
        open: input.open ?? (() => true),
        ...(input.isShown ? { isShown: input.isShown } : {}),
        readFile: (resource, signal) =>
          input.readFile?.(resource.path, signal) ??
          Promise.resolve({ text: "x", truncated: false }),
        ...(input.attach ? { attach: input.attach } : {}),
        attachSuffix: { context: "Context", excerpt: "Excerpt" },
        ...(input.readSource ? { readSource: (location) => input.readSource!(location.path) } : {}),
        ...(input.readRevision ? { readRevision: (fields) => input.readRevision!(fields) } : {}),
        ...(input.attachImage ? { attachImage: (image) => input.attachImage!(image) } : {}),
        ...(input.media ? { media: input.media } : {}),
        ...(input.readActivity ? { readActivity: input.readActivity } : {}),
      }),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  // The size of each message the page sends, as the WebView carries it.
  const sizes: number[] = [];
  client = createPluginRuntimeClient((message) => {
    const raw = JSON.stringify(message);
    sizes.push(raw.length);
    host.receive(raw);
  });
  return { client, host, sizes };
}

describe("workspace panel runtime", () => {
  it("hands out handlers only for the methods the workspace capability owns", () => {
    const handlers = workspacePanelCapability.handlers(follow, {
      access: () => access,
      open: () => true,
      readFile: async () => null,
      readSource: async () => null,
      readRevision: async () => null,
      attach: () => true,
      attachImage: () => true,
      attachSuffix: { context: "Context", excerpt: "Excerpt" },
      media: createWorkspacePanelMedia(),
    });
    expect(Object.keys(handlers).sort()).toEqual([...workspacePanelCapability.methods].sort());
    // Without services the panel offers nothing, so every call answers unavailable.
    expect(workspacePanelCapability.handlers(follow, undefined)).toEqual({});
  });

  it("mounts a listed panel with its project's activity and pushes each new snapshot", () => {
    const { client, host } = connect({});
    const mounts: unknown[] = [];
    const pushed: ActivitySnapshot[] = [];
    client.onMount(({ mount }) => mounts.push(mount));
    client.onActivity((next) => pushed.push(next));
    host.activity(snapshot("cached"));
    expect(pushed).toEqual([]);
    client.post({ _tag: "ready" });
    expect(mounts).toEqual([{ ...follow, activity: snapshot("cached") }]);
    const live = snapshot("live", [entry("e1", "src/a.ts")]);
    host.activity(live);
    host.activity({ ...live, scope: { ...scope, projectId: "other" } });
    expect(pushed).toEqual([live]);
  });

  it("mounts a delegated thread's real work, whose item ids nest their parents' ids", async () => {
    // A delegated agent's item ids carry its thread's id, percent-encoded again at each level.
    const native = `turn-item:provider:claudeAgent:native-item:${"thread%2525253Adelegated-task%2525253A".repeat(16)}`;
    const fileChange = (name: string, ordinal: number): OrchestrationV2TurnItem => ({
      id: TurnItemId.make(`${native}${name}`),
      threadId: v2ThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: name,
      startedAt: v2Now,
      completedAt: v2Now,
      updatedAt: v2Now,
      type: "file_change",
      fileName: `src/${name}.ts`,
    });
    const items = [fileChange("first", 1), fileChange("second", 2)];
    const activity = derivePluginActivity({
      scope: {
        environmentId: "env",
        projectId: v2Projection.thread.projectId,
        threadId: v2ThreadId,
      },
      status: "live",
      sequence: 1,
      projection: {
        ...v2Projection,
        visibleTurnItems: items.map((item) => ({
          position: item.ordinal,
          visibility: "local" as const,
          sourceThreadId: item.threadId,
          sourceItemId: item.id,
          item,
        })),
      },
    });
    const mount = workspacePanelMount({
      contributionId: "t3/follow/pane",
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity,
      canReadFiles: true,
      attach: null,
    });
    expect(mount).not.toBeNull();
    const asked: string[] = [];
    const { client, host } = connect({
      mount: mount!,
      access: () => ({ sourceThreadIds: [v2ThreadId], canReadFiles: true }),
      readActivity: async (resource) => {
        asked.push(resource.itemId);
        return { ok: true, kind: "diff", change: { fileName: resource.itemId.slice(-6) } };
      },
    });
    const shown: ActivitySnapshot[] = [];
    client.onMount((message) => {
      if (message.mount.surface === "workspace.panel") shown.push(message.mount.activity);
    });
    client.onActivity((next) => shown.push(next));
    client.post({ _tag: "ready" });
    host.activity({ ...activity, sequence: 2 });
    expect(shown).toEqual([activity, { ...activity, sequence: 2 }]);
    for (const entry of shown[1]!.entries)
      await client.request("workspace.readResource", {
        resource: entry.targets.find((target) => target.kind === "diff")!,
      });
    expect(asked).toEqual([`${native}first`, `${native}second`]);
  });

  it("leaves out work the bridge cannot carry, marked truncated, and keeps the panel", () => {
    const good = entry("e1", "src/a.ts");
    const unreadable = entry("e2", "x".repeat(300));
    const mixed = snapshot("live", [unreadable, good]);
    const mount = workspacePanelMount({
      contributionId: "t3/follow/pane",
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: mixed,
      canReadFiles: true,
      attach: null,
    });
    const kept = { ...snapshot("live", [good]), truncated: true };
    expect(mount?.activity).toEqual(kept);
    const { client, host } = connect({});
    const pushed: ActivitySnapshot[] = [];
    client.onActivity((next) => pushed.push(next));
    client.post({ _tag: "ready" });
    host.activity(mixed);
    expect(pushed).toEqual([kept]);
  });

  it("keeps one page across a reconnect: the host pushes snapshots and never remounts it", () => {
    const { client, host } = connect({});
    let mounts = 0;
    const statuses: string[] = [];
    client.onMount(() => mounts++);
    client.onActivity((next) => statuses.push(next.status));
    client.post({ _tag: "ready" });
    for (const status of ["cached", "synchronizing", "live"] as const)
      host.activity(snapshot(status));
    expect({ mounts, statuses }).toEqual({
      mounts: 1,
      statuses: ["cached", "synchronizing", "live"],
    });
  });

  it("cancels what an old connection asked once the host fences it, and answers later calls afresh", async () => {
    const reads: AbortSignal[] = [];
    const { client, host } = connect({
      readFile: (_path, signal) =>
        new Promise((resolve) => {
          reads.push(signal);
          signal.addEventListener("abort", () => resolve(null));
        }),
    });
    client.post({ _tag: "ready" });
    const pending = client.request("workspace.readResource", { resource: file("src/a.ts") });
    host.cancelRequests();
    expect(await pending).toEqual({ ok: false, code: "cancelled" });
    expect(reads[0]!.aborted).toBe(true);
  });

  it("opens threads, pull requests, web pages and checkout files by web's rules", () => {
    const route = (resource: WorkspaceResource, current = access) =>
      workspaceResourceDestination(follow, current, resource);
    expect(
      route({ kind: "thread", environmentId: "env", threadId: "t", targetThreadId: "child" }),
    ).toEqual({
      status: "open",
      destination: { kind: "thread", environmentId: "env", threadId: "child" },
    });
    expect(
      route({ kind: "thread", environmentId: "env", threadId: "t", targetThreadId: "x" }),
    ).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    // A phone answers a pending request in its own thread. A panel names only its sources'.
    const ask = { kind: "runtime-request", environmentId: "env", requestId: "ask" } as const;
    expect(route({ ...ask, threadId: "child" })).toEqual({
      status: "open",
      destination: { kind: "thread", environmentId: "env", threadId: "child", requestId: "ask" },
    });
    for (const other of [
      { ...ask, threadId: "x" },
      { ...ask, threadId: "child", projectId: "q" },
      { ...ask, threadId: "child", environmentId: "other" },
    ])
      expect(route(other)).toEqual({ status: "refused", reason: "scope-mismatch" });
    const pr = {
      kind: "pull-request",
      environmentId: "env",
      threadId: "child",
      repository: "o/r",
      number: 7,
      url: "https://github.com/o/r/pull/7",
    } as const;
    expect(route({ ...pr, projectId: "p" })).toMatchObject({ status: "open" });
    expect(route({ ...pr, projectId: "q" })).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    expect(
      route({ kind: "url", environmentId: "env", threadId: "t", url: "https://x.dev" }),
    ).toEqual({
      status: "open",
      destination: { kind: "url", url: "https://x.dev" },
    });
    expect(route({ kind: "url", environmentId: "env", threadId: "t", url: "file:///etc" })).toEqual(
      {
        status: "refused",
        reason: "unavailable",
      },
    );
    expect(route(file("src/a.ts"))).toMatchObject({ status: "open" });
    expect(route(file("src/a.ts"), { ...access, canReadFiles: false })).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    for (const path of ["/etc/passwd", "../x", "a/./b", "C:\\x"])
      expect(route(file(path))).toEqual({ status: "refused", reason: "unavailable" });
    expect(route(file("src/a.ts", "elsewhere"))).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    expect(route({ kind: "command", environmentId: "env", threadId: "t", itemId: "i" })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
  });

  it("checks the bridge and the panel's current threads before opening or reading", async () => {
    const opened: WorkspaceResourceDestination[] = [];
    let current = access;
    const { client } = connect({
      access: () => current,
      open: (destination) => (opened.push(destination), true),
      readFile: async (path) => ({ text: `contents of ${path}`, truncated: false }),
    });
    client.post({ _tag: "ready" });
    expect(await client.request("workspace.openResource", { resource: file("src/a.ts") })).toEqual({
      status: "completed",
    });
    expect(await client.request("workspace.readResource", { resource: file("src/a.ts") })).toEqual({
      ok: true,
      name: "src/a.ts",
      text: "contents of src/a.ts",
      truncated: false,
    });
    // Another environment never reaches the handlers; a thread that left the scope is refused there.
    expect(
      await client.request("workspace.openResource", {
        resource: { ...file("src/a.ts"), environmentId: "other" },
      }),
    ).toEqual({ ok: false, code: "forbidden" });
    current = { ...access, sourceThreadIds: ["t"] };
    expect(
      await client.request("workspace.readResource", { resource: file("src/a.ts", "child") }),
    ).toEqual({ ok: false, code: "forbidden" });
    expect(
      await client.request("workspace.openResource", { resource: file("src/a.ts", "child") }),
    ).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(opened).toHaveLength(1);
  });

  it("refuses every other surface's methods and another plugin's reads", async () => {
    const { client } = connect({});
    client.post({ _tag: "ready" });
    expect(await client.request("page.open", { pageId: "t3/follow/other" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await client.request("pullRequest.readRevisionFile", { path: "a" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    // No feature context was given, so even the panel's own plugin cannot read.
    expect(
      await client.request("feature.invoke", {
        identity: { pluginId: "t3/follow", releaseId: "1", hostApiVersion: "1" },
        operation: { localId: "x", version: "1", access: "read", scope: "project" } as never,
        input: {},
        scope: { environmentId: "env", projectId: "p" } as never,
      }),
    ).toMatchObject({ ok: false });
  });

  it("refuses a mount whose fields would not pass the bridge", () => {
    expect(
      workspacePanelMount({
        contributionId: "",
        release: { pluginId: "t3/follow", releaseId: "1" },
        activity: snapshot("live"),
        canReadFiles: true,
        attach: null,
      }),
    ).toBeNull();
  });

  it("attaches captured context to the panel's thread draft, as web names and writes it", async () => {
    const attached: Array<{ name: string; body: string }> = [];
    let current = access;
    const { client } = connect({
      access: () => current,
      attach: (file) => (attached.push(file), true),
    });
    client.post({ _tag: "ready" });
    const observation = {
      id: "obs-1",
      resource: file("src/a.ts"),
      label: "src/a.ts",
      text: "export const a = 1;",
      truncated: false,
    };
    expect(await client.request("workspace.attachObservation", { observation })).toEqual({
      status: "completed",
    });
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, id: "obs-2", truncated: true },
      }),
    ).toEqual({ status: "completed" });
    expect(attached).toEqual([
      { name: "file-Context-obs-1.txt", body: "src/a.ts\nenv / t\n\nexport const a = 1;" },
      { name: "file-Excerpt-obs-2.txt", body: "src/a.ts\nenv / t\n\nexport const a = 1;" },
    ]);
    // Out of scope, without the grant, without file reads or too large: refused, nothing written.
    const refusals = [
      { ...observation, resource: file("src/a.ts", "elsewhere") },
      { ...observation, text: "x".repeat(5000) },
    ];
    expect(
      await client.request("workspace.attachObservation", { observation: refusals[0]! }),
    ).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(
      await client.request("workspace.attachObservation", { observation: refusals[1]! }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    current = { ...access, attach: null };
    expect(await client.request("workspace.attachObservation", { observation })).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    current = { ...access, canReadFiles: false };
    expect(await client.request("workspace.attachObservation", { observation })).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, resource: { ...file("src/a.ts"), environmentId: "other" } },
      }),
    ).toEqual({ ok: false, code: "forbidden" });
    expect(attached).toHaveLength(2);
  });

  it("opens nothing once the panel is no longer the screen shown, even after a read", async () => {
    const opened: WorkspaceResourceDestination[] = [];
    let shown = true;
    const digest = "a".repeat(64);
    const sha = "b".repeat(64);
    const { client } = connect({
      open: (destination) => (opened.push(destination), true),
      isShown: () => shown,
      // Back removes the panel while its source is read.
      readSource: async () => {
        shown = false;
        return { text: "a\nb\nc", checkoutDigest: digest, sha256: sha };
      },
    });
    client.post({ _tag: "ready" });
    const location = {
      ...scope,
      kind: "workspace" as const,
      checkoutDigest: digest,
      path: "src/a.ts",
      line: 3,
      sha256: sha,
    };
    expect(await client.request("workspace.openSource", { location })).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(await client.request("workspace.openResource", { resource: file("src/a.ts") })).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(opened).toEqual([]);
  });

  it("opens a workspace source only when its checkout and bytes are the ones the panel saw", async () => {
    const opened: WorkspaceResourceDestination[] = [];
    const digest = "a".repeat(64);
    const sha = "b".repeat(64);
    let read: WorkspaceSourceRead | null = { text: "a\nb\nc", checkoutDigest: digest, sha256: sha };
    const { client } = connect({
      open: (destination) => (opened.push(destination), true),
      readSource: async () => read,
    });
    client.post({ _tag: "ready" });
    const location = {
      ...scope,
      kind: "workspace" as const,
      checkoutDigest: digest,
      path: "src/a.ts",
      line: 3,
      sha256: sha,
    };
    expect(await client.request("workspace.openSource", { location })).toEqual({
      status: "completed",
    });
    expect(opened).toEqual([
      { kind: "file", environmentId: "env", threadId: "t", path: "src/a.ts", line: 3 },
    ]);
    expect(
      await client.request("workspace.openSource", { location: { ...location, line: 9 } }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    read = { text: "a", checkoutDigest: "c".repeat(64), sha256: sha };
    expect(await client.request("workspace.openSource", { location })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    read = null;
    expect(await client.request("workspace.openSource", { location })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(
      await client.request("workspace.openSource", { location: { ...location, projectId: "q" } }),
    ).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(
      await client.request("workspace.openSource", {
        location: {
          ...scope,
          kind: "review",
          host: "github.com",
          repository: "o/r",
          number: 1,
          side: "head",
          commit: "d".repeat(40),
          path: "src/a.ts",
          sha256: sha,
        },
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    expect(opened).toHaveLength(1);
  });

  it("opens a reviewed revision read-only only when its side, commit, path and bytes match", async () => {
    const text = "line 1\nline 2";
    const hash = bytesToHex(sha256(new TextEncoder().encode(text)));
    const asked: WorkspaceRevisionInput[] = [];
    let read: WorkspaceRevisionRead | null = {
      text,
      reviewed: { side: "head", commit: "d".repeat(40), path: "src/a.ts" },
    };
    const opened: WorkspaceResourceDestination[] = [];
    const { client } = connect({
      open: (destination) => (opened.push(destination), true),
      readRevision: async (fields) => (asked.push(fields), read),
    });
    client.post({ _tag: "ready" });
    const location = {
      ...scope,
      kind: "review" as const,
      host: "github.com",
      repository: "o/r",
      number: 7,
      side: "head" as const,
      commit: "D".repeat(40),
      path: "src/a.ts",
      line: 2,
      sha256: hash,
    };
    expect(await client.request("workspace.openSource", { location })).toEqual({
      status: "completed",
    });
    // The server reads exactly web's fields, with the commit lowercased and the panel's project.
    expect(asked[0]).toEqual({
      projectId: "p",
      threadId: "t",
      host: "github.com",
      repository: "o/r",
      number: 7,
      side: "head",
      commit: "d".repeat(40),
      path: "src/a.ts",
    });
    expect(opened).toEqual([
      {
        kind: "revision",
        environmentId: "env",
        threadId: "t",
        revision: { ...asked[0], line: 2, text },
      },
    ]);
    const refusedWith = async (next: typeof read, change: Partial<typeof location> = {}) => {
      read = next;
      return client.request("workspace.openSource", { location: { ...location, ...change } });
    };
    const reviewed = { side: "head" as const, commit: "d".repeat(40), path: "src/a.ts" };
    expect(await refusedWith({ text, reviewed: { ...reviewed, side: "base" } })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await refusedWith({ text, reviewed: { ...reviewed, path: "src/b.ts" } })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await refusedWith({ text: "changed", reviewed })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    expect(await refusedWith({ text, reviewed }, { line: 3 })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await refusedWith(null)).toEqual({ status: "refused", reason: "unavailable" });
    expect(await refusedWith({ text, reviewed }, { path: "../x" })).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await refusedWith({ text, reviewed }, { threadId: "elsewhere" })).toEqual({
      status: "refused",
      reason: "scope-mismatch",
    });
    expect(opened).toHaveLength(1);
  });

  it("refuses a workspace line counted against bytes it does not name", async () => {
    const { client } = connect({ readSource: async () => null });
    client.post({ _tag: "ready" });
    expect(
      await client.request("workspace.openSource", {
        location: {
          ...scope,
          kind: "workspace",
          checkoutDigest: "a".repeat(64),
          path: "a.ts",
          line: 1,
        },
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
  });

  it("attaches a relayed frame by reference to its original bytes, once, while its mount holds it", async () => {
    const images: Array<{ name: string; mimeType: string; bytes: Uint8Array }> = [];
    let current = access;
    const media = createWorkspacePanelMedia();
    const { client, sizes } = connect({
      access: () => current,
      media,
      attachImage: (image) => (images.push(image), true),
    });
    client.post({ _tag: "ready" });
    const preview = { kind: "preview" as const, environmentId: "env", threadId: "t", tabId: "tab" };
    const original = new Uint8Array(900_000).fill(7);
    const frameId = media.frames.put({
      resource: preview,
      mimeType: "image/jpeg",
      bytes: original,
      capturedAt: "frame-time",
    })!;
    const observation = {
      id: "obs-9",
      resource: preview,
      label: "Preview",
      text: "",
      truncated: false,
    };
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, image: { frameId } },
      }),
    ).toEqual({ status: "completed" });
    expect(images).toEqual([
      expect.objectContaining({
        name: "preview-obs-9.jpeg",
        mimeType: "image/jpeg",
        bytes: original,
      }),
    ]);
    // The page sent a reference, never the bytes.
    expect(Math.max(...sizes)).toBeLessThan(2_000);
    // A reference resolves once, only for its own resource, and not after its mount is disposed.
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, image: { frameId } },
      }),
    ).toEqual({ status: "refused", reason: "stale-observation" });
    const other = media.frames.put({
      resource: preview,
      mimeType: "image/png",
      bytes: original,
      capturedAt: "t",
    })!;
    expect(
      await client.request("workspace.attachObservation", {
        observation: {
          ...observation,
          resource: { ...preview, tabId: "other" },
          image: { frameId: other },
        },
      }),
    ).toEqual({ status: "refused", reason: "stale-observation" });
    current = { ...access, attach: null };
    const third = media.frames.put({
      resource: preview,
      mimeType: "image/png",
      bytes: original,
      capturedAt: "t",
    })!;
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, image: { frameId: third } },
      }),
    ).toEqual({ status: "refused", reason: "permission-denied" });
    current = access;
    const fourth = media.frames.put({
      resource: preview,
      mimeType: "image/png",
      bytes: original,
      capturedAt: "t",
    })!;
    media.dispose();
    expect(
      await client.request("workspace.attachObservation", {
        observation: { ...observation, image: { frameId: fourth } },
      }),
    ).toEqual({ status: "refused", reason: "stale-observation" });
    expect(images).toHaveLength(1);
  });

  it("takes an image in parts up to desktop's limit, each inside the bridge cap", async () => {
    const images: Array<{ name: string; mimeType: string; bytes: Uint8Array }> = [];
    const media = createWorkspacePanelMedia();
    const { client, sizes } = connect({
      media,
      attachImage: (image) => (images.push(image), true),
    });
    client.post({ _tag: "ready" });
    const preview = {
      kind: "device" as const,
      environmentId: "env",
      threadId: "t",
      hostId: "h",
      deviceId: "d",
      platform: "ios" as const,
      name: "Phone",
    };
    const send = async (transferId: string, bytes: Uint8Array, mimeType = "image/png" as const) => {
      let answer: unknown = null;
      for (let offset = 0; offset < bytes.length; offset += WORKSPACE_IMAGE_PART_BYTES) {
        answer = await client.request("workspace.imagePart", {
          transferId,
          offset,
          base64: Buffer.from(bytes.subarray(offset, offset + WORKSPACE_IMAGE_PART_BYTES)).toString(
            "base64",
          ),
          ...(offset === 0
            ? {
                header: {
                  observation: { id: transferId, resource: preview, label: "Phone" },
                  mimeType,
                  totalBytes: bytes.length,
                  capturedAt: "now",
                },
              }
            : {}),
        });
        // The page stops at the first answer that is not "more", as its sender does.
        const more =
          typeof answer === "object" &&
          answer !== null &&
          "status" in answer &&
          answer.status === "more";
        if (!more) return answer;
      }
      return answer;
    };
    const atLimit = new Uint8Array(WORKSPACE_IMAGE_MAX_BYTES).fill(3);
    expect(await send("big", atLimit)).toEqual({ status: "completed" });
    expect(images[0]!.bytes).toEqual(atLimit);
    expect(images[0]!.name).toBe("device-big.png");
    // Every message stayed under the 2 MB bridge cap.
    expect(Math.max(...sizes)).toBeLessThan(2 * 1024 * 1024);
    expect(await send("over", new Uint8Array(WORKSPACE_IMAGE_MAX_BYTES + 1).fill(1))).toEqual({
      status: "refused",
      reason: "unavailable",
    });
    expect(await send("gif", new Uint8Array(10), "image/gif" as never)).toEqual({
      ok: false,
      code: "invalid-input",
    });
    expect(images).toHaveLength(1);
  });

  it("keeps the latest verified revisions for the viewer and forgets the oldest", () => {
    const store = createVerifiedRevisionStore(2);
    const revision = {
      projectId: "p",
      host: "h",
      repository: "o/r",
      number: 1,
      side: "head" as const,
      commit: "c",
      path: "a",
      text: "x",
    };
    const first = store.put(revision);
    const second = store.put({ ...revision, text: "y" });
    const third = store.put({ ...revision, text: "z" });
    expect([store.get(first), store.get(second)?.text, store.get(third)?.text]).toEqual([
      null,
      "y",
      "z",
    ]);
  });
});
