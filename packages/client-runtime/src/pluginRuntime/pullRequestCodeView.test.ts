import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it } from "@rstest/core";

import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { createPluginRuntimeClient } from "./client.ts";
import {
  answerFeatureCommand,
  answerFeatureInvoke,
  featureBridgeAvailability,
  featureBridgeContext,
  type FeatureBridgeContext,
  type FeatureCommandParams,
  type FeatureInvokeParams,
} from "./featureBridge.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS,
  pullRequestCodeViewFeatureContext,
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  pullRequestCodeViewReads,
  pullRequestCodeViewRelease,
  pullRequestLinkedThread,
  pullRequestRevealTarget,
  pullRequestRevisionFile,
  readCodeViewFeature,
} from "./pullRequestCodeView.ts";
import {
  PULL_REQUEST_DESCRIPTION_MAX_LENGTH,
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
} from "./protocol.ts";

const text = "one\ntwo changed\nthree\n";
// `git hash-object` of `text`: the blob a trusted read must match.
const blob = "289bbdaa210949cf5dce0494e5c5dc22e0ea4a39";
const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..289bbda 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " one",
  "-two",
  "+two changed",
  " three",
  "",
].join("\n");

describe("pull request code view mounts", () => {
  const parsed = parsePatchFiles(patch)[0]!.files[0]!;
  const file = {
    path: "src/a.ts",
    previousPath: null,
    changeType: parsed.type,
    additions: 1,
    deletions: 1,
    newObjectId: parsed.newObjectId,
    hunks: parsed.hunks,
  };

  it("carries changed ranges, unresolved threads and the side of each path", () => {
    const mount = pullRequestCodeViewMount({
      contributionId: "t3/pr-lens/diagrams",
      environmentId: "env",
      url: "https://github.com/o/r/pull/1",
      headOid: "h".repeat(40),
      commitOid: null,
      files: [file],
      hasMoreFiles: false,
      reviewThreads: [
        { path: "src/a.ts", isResolved: false },
        { path: "src/a.ts", isResolved: true },
        { path: "src/b.ts", isResolved: false },
      ],
      reviewThreadsTruncated: true,
      canQueryProjectCode: true,
    });
    expect(mount.props.files).toEqual([
      {
        path: "src/a.ts",
        pathSide: "right",
        changedRanges: [
          { side: "left", startLine: 2, endLine: 2 },
          { side: "right", startLine: 2, endLine: 2 },
        ],
        additions: 1,
        deletions: 1,
        unresolvedThreads: 1,
      },
    ]);
    expect(mount.props.reviewThreadsTruncated).toBe(true);
  });

  it("trusts a whole-file read only when it matches the patch's blob", async () => {
    expect(parsed.newObjectId).toBe(blob.slice(0, 7));
    expect(
      pullRequestRevisionFile({
        text,
        newObjectId: parsed.newObjectId,
        commitOid: null,
        headOid: "h".repeat(40),
      }),
    ).toEqual({ status: "ok", revision: "h".repeat(40), text });
    expect(
      pullRequestRevisionFile({
        text: "moved on\n",
        newObjectId: parsed.newObjectId,
        commitOid: null,
        headOid: "h".repeat(40),
      }),
    ).toEqual({ status: "ok", revision: null, text: "moved on\n" });
    const handlers = pullRequestCodeViewHandlers({
      isShown: () => true,
      commitOid: null,
      headOid: "h".repeat(40),
      readChangedFile: async () => ({ text, newObjectId: file.newObjectId }),
      reveal: async () => "accepted",
      projectCode: {
        freshness: false,
        affected: false,
        query: async () => ({ ok: true, value: 0 }),
      },
      readFeature: async () => ({ ok: false, code: "forbidden" }),
    });
    expect(
      await handlers["pullRequest.readRevisionFile"]!(
        { path: "src/a.ts" },
        new AbortController().signal,
      ),
    ).toEqual({ status: "ok", revision: "h".repeat(40), text });
  });

  it("opens the client's diff at a real line of a loaded file", () => {
    expect(pullRequestRevealTarget([file], "src/a.ts", { side: "right", line: 2 })).toEqual({
      status: "accepted",
      path: "src/a.ts",
      focus: { side: "new", start: 2, end: 2 },
    });
    expect(pullRequestRevealTarget([file], "src/a.ts", { side: "left", line: 0 })).toEqual({
      status: "invalid-line",
    });
    expect(pullRequestRevealTarget([file], "src/missing.ts", undefined)).toEqual({
      status: "unavailable",
    });
  });
});

describe("pull request code view reads", () => {
  const { hostApiVersion } = featureHostCompatibility;
  const viewer = { pluginId: "example/viewer", releaseId: "r1", hostApiVersion };
  const other = { pluginId: "example/other", releaseId: "r7", hostApiVersion };
  const read = <Scope extends "thread" | "project" | "environment">(
    localId: string,
    scope: Scope,
  ) => ({ localId, version: "1", scope, access: "read" }) as const;
  const plugins = [
    {
      ...viewer,
      available: true,
      generation: "g1",
      operations: [read("map", "project"), read("notes", "thread"), read("usage", "environment")],
      domains: [
        { localId: "maps", stateVersion: 1, commands: [{ localId: "write", version: "1" }] },
      ],
    },
    {
      ...other,
      available: true,
      generation: "g2",
      operations: [read("graph", "project"), read("trace", "thread")],
      domains: [
        { localId: "traces", stateVersion: 1, commands: [{ localId: "run", version: "1" }] },
      ],
    },
  ] as unknown as FeatureBridgeContext["config"]["featurePlugins"];
  const config = {
    environment: { environmentId: "env" },
    featurePlugins: plugins,
  } as unknown as NonNullable<Parameters<typeof featureBridgeContext>[0]["config"]>;
  const VIEW = "example/viewer/review";
  const contributions = [
    { id: VIEW, surface: "pull-request.code-view", ...viewer },
    { id: "example/other/review", surface: "pull-request.code-view", ...other },
  ];
  /** The context a phone's feature bridge holds for the review's project, as `useFeatureBridge` builds it. */
  const bridge = (
    overrides: {
      canRead?: boolean;
      canOperate?: boolean;
      projectId?: string;
      threadId?: string;
    } = {},
  ) =>
    featureBridgeContext({
      owner: {
        environmentId: "env",
        projectId: overrides.projectId ?? "p",
        threadId: overrides.threadId ?? null,
      },
      config,
      admitted: pullRequestCodeViewRelease(config, "env", contributions, VIEW),
      canRead: overrides.canRead ?? true,
      canReadFiles: false,
      canOperate: overrides.canOperate ?? true,
    });
  const ids = (operations: ReadonlyArray<{ pluginId: string; localId: string }>) =>
    operations.map(({ pluginId, localId }) => `${pluginId}:${localId}`);

  it("offers a review linked to no thread only its own plugin's project reads", () => {
    const context = pullRequestCodeViewFeatureContext(bridge(), VIEW);
    expect(context?.scope).toEqual({ environmentId: "env", projectId: "p", threadId: null });
    expect(context?.operations).toEqual([{ ...viewer, ...read("map", "project") }]);
    // Even a context that admitted another release lists none of its reads for this view.
    const wide = featureBridgeContext({
      owner: { environmentId: "env", projectId: "p", threadId: null },
      config,
      admitted: [viewer, other],
      canRead: true,
      canReadFiles: false,
    });
    expect(ids(pullRequestCodeViewFeatureContext(wide, VIEW)!.operations)).toEqual([
      "example/viewer:map",
    ]);
  });

  it("offers nothing without the read grant, a context, or the exact release that contributed the view", () => {
    expect(pullRequestCodeViewFeatureContext(bridge({ canRead: false }), VIEW)?.operations).toEqual(
      [],
    );
    expect(pullRequestCodeViewFeatureContext(undefined, VIEW)).toBeNull();
    // The environment runs another release of the plugin than the one the view came from.
    expect(
      pullRequestCodeViewRelease(
        config,
        "env",
        [{ id: VIEW, surface: "pull-request.code-view", ...viewer, releaseId: "r0" }],
        VIEW,
      ),
    ).toEqual([]);
    expect(pullRequestCodeViewRelease(config, "other-env", contributions, VIEW)).toEqual([]);
    // Another surface's contribution under the same id is not the view.
    expect(
      pullRequestCodeViewRelease(
        config,
        "env",
        [{ id: VIEW, surface: "navigation.page", ...viewer }],
        VIEW,
      ),
    ).toEqual([]);
  });

  it("offers a linked review every plugin's thread and project reads, each in the scope it runs in", () => {
    const owner = { environmentId: "env", projectId: "p", threadId: "t" };
    const context = featureBridgeContext({
      owner,
      config,
      admitted: [viewer, other],
      canRead: true,
      canReadFiles: false,
    })!;
    const reads = pullRequestCodeViewReads({
      featurePlugins: plugins,
      scope: owner,
      own: (pluginId) => pluginId === viewer.pluginId,
      available: (identity, operation, scope) =>
        featureBridgeAvailability(context, identity, operation, scope).available,
    });
    expect(ids(reads.map(({ operation }) => operation))).toEqual([
      "example/viewer:map",
      "example/viewer:notes",
      "example/other:graph",
      "example/other:trace",
    ]);
    const project = { type: "project", environmentId: "env", projectId: "p" };
    expect(reads.map(({ scope }) => scope)).toEqual([project, owner, project, owner]);
    // A thread's scope never satisfies a project read, so one offered in it could not be called.
    expect(
      featureBridgeAvailability(context, viewer, read("map", "project"), owner).available,
    ).toBe(false);
  });

  it("runs a phone's read through the feature bridge, in the review's project and as its own release", async () => {
    const sent: Array<readonly [FeatureInvokeParams, string]> = [];
    let context = bridge();
    const invoke = (params: FeatureInvokeParams, signal: AbortSignal) =>
      answerFeatureInvoke(context ?? null, params, signal, async (input, generation) => {
        sent.push([input, generation]);
        return { ok: true, value: "map" };
      });
    const readFeature = readCodeViewFeature(invoke, {
      environmentId: "env",
      projectId: "p",
      threadId: null,
    });
    const signal = new AbortController().signal;
    const map = { ...viewer, ...read("map", "project") };
    expect(await readFeature(map, { q: 1 }, signal)).toEqual({ ok: true, value: "map" });
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({
      identity: viewer,
      input: { q: 1 },
      scope: { type: "project", environmentId: "env", projectId: "p" },
      deadlineMs: PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS,
    });
    expect(sent[0]![1]).toBe("g1");

    // Another plugin's read, a thread read and a read after the grant is lost all stop at the bridge.
    expect(await readFeature({ ...other, ...read("graph", "project") }, {}, signal)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    expect(await readFeature({ ...viewer, ...read("notes", "thread") }, {}, signal)).toEqual({
      ok: false,
      code: "forbidden",
    });
    context = bridge({ canRead: false });
    expect(await readFeature(map, {}, signal)).toMatchObject({ ok: false, code: "forbidden" });
    // A bridge bound to another project refuses the review's project.
    context = bridge({ projectId: "q" });
    expect(await readFeature(map, {}, signal)).toMatchObject({ ok: false, code: "invalid-scope" });
    expect(sent).toHaveLength(1);
  });

  describe("the thread a review is linked to", () => {
    const pullRequest = { projectId: "p", host: "github.com", repository: "o/r", number: 7 };
    const link = { host: "github.com", repository: "o/r", number: 7, source: "manual" };
    type Threads = Parameters<typeof pullRequestLinkedThread>[0]["threads"];
    const thread = (id: string, overrides: object = {}) => ({
      environmentId: "env",
      id,
      projectId: "p",
      pullRequests: [link],
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...overrides,
    });
    const linked = (
      threads: ReadonlyArray<object>,
      overrides: Partial<Parameters<typeof pullRequestLinkedThread>[0]> = {},
    ) =>
      pullRequestLinkedThread({
        environmentId: "env",
        pullRequest,
        opener: null,
        threads: threads as unknown as Threads,
        ...overrides,
      });
    const opener = { environmentId: "env", threadId: "t" };

    it("is the thread the reader came from while that thread links the pull request", () => {
      const others = [thread("a", { updatedAt: "2026-12-09T00:00:00.000Z" }), thread("t")];
      expect(linked(others, { opener })).toBe("t");
      // It links another pull request, or its link to this one was dismissed: the other counts.
      const dismissed = [{ ...link, source: "stack-dismissed" }];
      expect(linked([others[0]!, thread("t", { pullRequests: dismissed })], { opener })).toBe("a");
      expect(linked([thread("t", { pullRequests: dismissed })], { opener })).toBeNull();
      expect(
        linked([thread("t")], { opener, pullRequest: { ...pullRequest, number: 8 } }),
      ).toBeNull();
      expect(
        linked([thread("t")], { opener, pullRequest: { ...pullRequest, host: "gitlab.com" } }),
      ).toBeNull();
      expect(
        linked([thread("t")], { opener, pullRequest: { ...pullRequest, host: undefined } }),
      ).toBeNull();
    });

    it("finds a thread for a review opened from a list: the one that opened the pull request, else the most recently active", () => {
      expect(linked([])).toBeNull();
      expect(linked([thread("only")])).toBe("only");
      const older = thread("older", { updatedAt: "2026-11-01T00:00:00.000Z" });
      const newer = thread("newer", { updatedAt: "2026-12-20T00:00:00.000Z" });
      expect(linked([older, newer])).toBe("newer");
      const creator = thread("creator", {
        updatedAt: "2026-10-01T00:00:00.000Z",
        pullRequests: [{ ...link, source: "created" }],
      });
      expect(linked([older, creator, newer])).toBe("creator");
      // The thread a review resolved to stays its thread while it still links the pull request.
      expect(linked([older, creator, newer], { prior: "older" })).toBe("older");
      expect(linked([creator, newer], { prior: "older" })).toBe("creator");
    });

    it("never takes a thread of another project or environment, even one that opened the pull request", () => {
      const created = [{ ...link, source: "created" }];
      const foreign = [
        thread("other-project", { projectId: "q", pullRequests: created }),
        thread("other-environment", { environmentId: "other", pullRequests: created }),
        thread("no-project", { projectId: null, pullRequests: created }),
      ];
      expect(linked(foreign)).toBeNull();
      expect(linked(foreign, { prior: "other-project" })).toBeNull();
      expect(
        linked(foreign, { opener: { environmentId: "env", threadId: "other-project" } }),
      ).toBeNull();
      expect(
        linked(foreign, { opener: { environmentId: "other", threadId: "other-environment" } }),
      ).toBeNull();
      expect(linked([...foreign, thread("mine")])).toBe("mine");
    });
  });

  it("offers a phone's linked review its own plugin's thread and project reads, and runs each in its scope", async () => {
    const wide = featureBridgeContext({
      owner: { environmentId: "env", projectId: "p", threadId: "t" },
      config,
      admitted: [viewer, other],
      canRead: true,
      canReadFiles: false,
    });
    const context = pullRequestCodeViewFeatureContext(wide, VIEW)!;
    expect(context.scope).toEqual({ environmentId: "env", projectId: "p", threadId: "t" });
    expect(ids(context.operations)).toEqual(["example/viewer:map", "example/viewer:notes"]);

    const scopes: unknown[] = [];
    const linked = bridge({ threadId: "t" });
    const readFeature = readCodeViewFeature(
      (params, signal) =>
        answerFeatureInvoke(linked ?? null, params, signal, async (input) => {
          scopes.push(input.scope);
          return { ok: true, value: null };
        }),
      { environmentId: "env", projectId: "p", threadId: "t" },
    );
    const signal = new AbortController().signal;
    await readFeature({ ...viewer, ...read("map", "project") }, {}, signal);
    await readFeature({ ...viewer, ...read("notes", "thread") }, {}, signal);
    expect(scopes).toEqual([
      { type: "project", environmentId: "env", projectId: "p" },
      { environmentId: "env", projectId: "p", threadId: "t" },
    ]);
  });

  it("lets a phone's view command only as its own plugin, in the thread its review is linked to", async () => {
    const write = (overrides: Partial<FeatureCommandParams> = {}) =>
      ({
        identity: viewer,
        domainId: "maps",
        command: { localId: "write", version: "1" },
        input: {},
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
        commandId: "c-1",
        ...overrides,
      }) as FeatureCommandParams;
    let context = bridge({ threadId: "t" });
    const sent: string[] = [];
    const review = (feature: FeatureBridgeContext | undefined) =>
      pullRequestCodeViewMount({
        contributionId: VIEW,
        environmentId: "env",
        url: "https://github.com/o/r/pull/7",
        headOid: null,
        commitOid: null,
        files: [],
        hasMoreFiles: false,
        reviewThreads: [],
        reviewThreadsTruncated: false,
        canQueryProjectCode: false,
        featureContext: pullRequestCodeViewFeatureContext(feature, VIEW),
        feature,
      });
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount: review(context),
      theme: "dark",
      locale: "en",
      handlers: () => ({
        "feature.command": (params, signal) =>
          answerFeatureCommand(context ?? null, params, signal, async (command, generation) => {
            sent.push(`${command.identity.pluginId}:${command.command.localId}:${generation}`);
            return {
              ok: true,
              commandId: command.commandId,
              value: 1,
              revision: 1,
              replayed: false,
            };
          }),
      }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    const command = (params: FeatureCommandParams) => client.request("feature.command", params);

    expect(await command(write())).toMatchObject({ ok: true, commandId: "c-1" });
    expect(sent).toEqual(["example/viewer:write:g1"]);
    // Another plugin's command never leaves the bridge, whatever the page names.
    expect(
      await command(
        write({ identity: other, domainId: "traces", command: { localId: "run", version: "1" } }),
      ),
    ).toEqual({ ok: false, code: "forbidden" });
    // The host opens no watch to a code view: it reads and commands, and no more.
    expect(
      await client.request("feature.watch", {
        identity: viewer,
        subscription: { localId: "feed", version: "1", domainId: "maps" },
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
      } as never),
    ).toEqual({ ok: false, code: "forbidden" });
    // Another thread or project is not the review's.
    expect(
      await command(
        write({ scope: { environmentId: "env", projectId: "p", threadId: "u" } as never }),
      ),
    ).toMatchObject({ ok: false, code: "invalid-scope" });

    // The thread stops linking the pull request: the view keeps its project and loses the thread.
    context = bridge();
    host.codeView(review(context));
    expect(await command(write())).toMatchObject({ ok: false, code: "invalid-scope" });
    // The operate grant is lost, then the release stops running here.
    context = bridge({ threadId: "t", canOperate: false });
    host.codeView(review(context));
    expect(await command(write())).toEqual({ ok: false, code: "forbidden" });
    context = undefined;
    host.codeView(review(context));
    expect(await command(write())).toEqual({ ok: false, code: "forbidden" });
    expect(sent).toHaveLength(1);
  });

  it("carries the title and description, and leaves out a description too long for the bridge", () => {
    const base = {
      contributionId: VIEW,
      environmentId: "env",
      url: "https://github.com/o/r/pull/1",
      headOid: null,
      commitOid: null,
      files: [],
      hasMoreFiles: false,
      reviewThreads: [],
      reviewThreadsTruncated: false,
      canQueryProjectCode: false,
    };
    const mount = pullRequestCodeViewMount({ ...base, title: "Fix the cache", description: "" });
    expect(mount.props).toMatchObject({ title: "Fix the cache", description: "" });
    expect(mount.featureContext).toBeNull();
    const long = pullRequestCodeViewMount({
      ...base,
      title: "Fix the cache",
      description: "x".repeat(PULL_REQUEST_DESCRIPTION_MAX_LENGTH + 1),
      featureContext: pullRequestCodeViewFeatureContext(bridge(), VIEW),
    });
    expect("description" in long.props).toBe(false);
    expect(long.props.title).toBe("Fix the cache");
    expect(long.featureContext?.operations).toHaveLength(1);
    expect("title" in pullRequestCodeViewMount(base).props).toBe(false);
  });
});
