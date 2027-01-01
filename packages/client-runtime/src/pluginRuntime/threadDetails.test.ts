import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import type { HostViewData, PluginRuntimeInbound, ViewMount } from "./protocol.ts";
import { decodePluginRuntimeInbound, pluginRuntimeDelivery } from "./protocol.ts";
import { threadDetailsMount, threadDetailsOwner, threadDetailsViewData } from "./threadDetails.ts";
import {
  applyOriginalReport,
  builtInDetailsLayout,
  forgetOriginalReport,
  type OriginalPlacement,
} from "./threadDetailsRules.ts";

const owner = { environmentId: "env", projectId: "p", threadId: "t" };
const project = { title: "Widgets", workspaceRoot: "/repo/widgets" };

/** A real runtime client and host joined through the exact script the native view injects. */
function connect(mount: ViewMount) {
  const originals: OriginalPlacement[] = [];
  const heights: number[] = [];
  const updates: HostViewData[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({}),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onOriginal: (placement) => originals.push(placement),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.onUpdate((data) => updates.push(data));
  client.onOriginalHeight((height) => heights.push(height));
  return { host, client, originals, updates, heights };
}

describe("thread details", () => {
  it("gives the view the project's name and the thread's worktree, else the checkout", () => {
    expect(threadDetailsViewData({ project, worktreePath: "/wt/feature" })).toEqual({
      projectName: "Widgets",
      workingDirectory: "/wt/feature",
    });
    expect(threadDetailsViewData({ project, worktreePath: null })).toEqual({
      projectName: "Widgets",
      workingDirectory: "/repo/widgets",
    });
    expect(threadDetailsViewData({ project: null, worktreePath: null })).toEqual({
      projectName: null,
      workingDirectory: null,
    });
  });

  it("scopes a readable thread to itself and a draft to its project, with no thread grant", () => {
    const shell = { projectId: "p", archivedAt: null, deletedAt: null };
    const thread = { kind: "thread", environmentId: "env", threadId: "t", thread: shell } as const;
    expect(threadDetailsOwner({ ...thread, canRead: true })).toEqual(owner);
    // As web's thread details card: no read grant, or a thread that is gone, shows no views.
    expect(threadDetailsOwner({ ...thread, canRead: false })).toBeNull();
    expect(threadDetailsOwner({ ...thread, thread: null, canRead: true })).toBeNull();
    expect(
      threadDetailsOwner({
        ...thread,
        thread: { ...shell, archivedAt: "2026-12-31" },
        canRead: true,
      }),
    ).toBeNull();
    expect(
      threadDetailsOwner({
        ...thread,
        thread: { ...shell, deletedAt: "2026-12-31" },
        canRead: true,
      }),
    ).toBeNull();
    expect(threadDetailsOwner({ kind: "draft", environmentId: "env", projectId: "p" })).toEqual({
      environmentId: "env",
      projectId: "p",
      threadId: null,
    });
  });

  it("mounts in its owner's scope with only the admitted releases", () => {
    const data = threadDetailsViewData({ project, worktreePath: null });
    const admitted = [{ pluginId: "t3/lens", releaseId: "1" }];
    const mount = threadDetailsMount({ owner, data, admitted, feature: null });
    expect(mount).toEqual({
      surface: "view",
      view: "thread.details",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      data,
      admitted,
    });
    // The mount survives the wire as the page decodes it.
    const script = pluginRuntimeDelivery({ _tag: "mount", mount, theme: "light", locale: "en" });
    const raw = JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!);
    expect(decodePluginRuntimeInbound(raw)).toMatchObject({ mount });
  });

  it("reports where the page places the built-in view once it mounts, then each change", () => {
    const data = threadDetailsViewData({ project, worktreePath: null });
    const { host, client, originals, heights } = connect(
      threadDetailsMount({ owner, data, admitted: [] }),
    );
    // The rows' height reaches the page once it is ready, and again after a reload.
    host.originalHeight(88);
    client.post({ _tag: "ready" });
    expect(heights).toEqual([88]);
    // A kept view: the page's layout effect reports before it posts `mounted`.
    client.post({ _tag: "original", shown: true, top: 24 });
    expect(originals).toEqual([]);
    client.post({ _tag: "mounted" });
    expect(originals).toEqual([{ shown: true, top: 24 }]);
    // A decorator's header grows, so the placeholder moves down.
    client.post({ _tag: "original", shown: true, top: 40 });
    // A replacement selected later drops the built-in view.
    client.post({ _tag: "original", shown: false });
    expect(originals.slice(1)).toEqual([{ shown: true, top: 40 }, { shown: false }]);
    // A reload that mounts with a replacement never reports the view placed.
    client.post({ _tag: "ready" });
    expect(heights).toEqual([88, 88]);
    client.post({ _tag: "mounted" });
    expect(originals.at(-1)).toEqual({ shown: false });
  });

  it("sends a details page only details, and a linked-items page only rows", () => {
    const data = threadDetailsViewData({ project, worktreePath: null });
    const details = connect(threadDetailsMount({ owner, data, admitted: [] }));
    details.client.post({ _tag: "ready" });
    details.host.update({ items: [] });
    const moved = { projectName: "Widgets", workingDirectory: "/wt/next" };
    details.host.update(moved);
    expect(details.updates).toEqual([moved]);

    const linked = connect({
      surface: "view",
      view: "thread.linked-items",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      data: { items: [] },
      admitted: [],
    });
    linked.client.post({ _tag: "ready" });
    linked.host.update(moved);
    linked.client.post({ _tag: "original", shown: false });
    linked.client.post({ _tag: "mounted" });
    expect(linked.updates).toEqual([]);
    expect(linked.originals).toEqual([]);
    linked.host.originalHeight(40);
    expect(linked.heights).toEqual([]);
  });

  it("draws the rows from the shown page's report only", () => {
    const over = { shown: true, top: 12 } as const;
    // A report from page a lands after the screen moved to page b.
    let kept = applyOriginalReport(null, "b", "a", over);
    expect(builtInDetailsLayout("b", kept)).toEqual({ mode: "inline" });
    kept = applyOriginalReport(kept, "b", "b", over);
    expect(builtInDetailsLayout("b", kept)).toEqual({ mode: "over", top: 12 });
    // Page a failing later leaves b's report; b failing returns the rows inline.
    expect(forgetOriginalReport(kept, "a")).toBe(kept);
    expect(builtInDetailsLayout("b", forgetOriginalReport(kept, "b"))).toEqual({ mode: "inline" });
    // The plugin removed: no page, so the rows are inline whatever was kept.
    expect(builtInDetailsLayout(null, kept)).toEqual({ mode: "inline" });
    const replaced = applyOriginalReport(kept, "b", "b", { shown: false });
    expect(builtInDetailsLayout("b", replaced)).toEqual({ mode: "hidden" });
  });
});
