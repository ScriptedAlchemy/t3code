import { describe, expect, it } from "@rstest/core";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import { answerFeatureInvoke, type FeatureBridgeContext } from "./featureBridge.ts";
import { createPluginRuntimeHost, type PluginRuntimeHandlers } from "./host.ts";
import type {
  PluginRuntimeInbound,
  PluginRuntimeOperation,
  PullRequestCodeViewMount,
  ViewMount,
} from "./protocol.ts";
import {
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  readProjectCodeForCodeView,
  type PullRequestCodeViewHost,
} from "./pullRequestCodeView.ts";

const operation: PluginRuntimeOperation = {
  pluginId: "t3/example",
  releaseId: "r1",
  hostApiVersion: "1",
  localId: "graph",
  version: "1",
  scope: "thread",
  access: "read",
};

const mount = (overrides: Partial<PullRequestCodeViewMount> = {}): PullRequestCodeViewMount => ({
  surface: "pull-request.code-view",
  contributionId: "t3/example/view",
  props: {
    environmentId: "env",
    url: "https://forge.invalid/o/r/pull/1",
    headOid: "a".repeat(40),
    commitOid: null,
    files: [{ path: "src/a.ts", additions: 1, deletions: 0, unresolvedThreads: 0 }],
    hasMoreFiles: false,
    reviewThreadsTruncated: false,
  },
  featureContext: {
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    operations: [operation],
  },
  canQueryProjectCode: false,
  ...overrides,
});

type Calls = Array<{ readonly method: string; readonly params: unknown }>;

/** Handlers that record every call that reached them and answer with `answer`. */
function recordingHandlers(
  calls: Calls,
  answer: (method: string) => Promise<unknown> = async () => ({ ok: true, value: "x" }),
): PluginRuntimeHandlers {
  const record =
    (method: string) =>
    (params: unknown): Promise<unknown> => {
      calls.push({ method, params });
      return answer(method);
    };
  return {
    "pullRequest.readRevisionFile": record("pullRequest.readRevisionFile"),
    "pullRequest.revealLocation": record("pullRequest.revealLocation"),
    "projectCode.query": record("projectCode.query"),
    "feature.read": record("feature.read"),
  };
}

/** Drives a host with raw page messages, the way an untrusted runtime page would. */
function page(input: {
  readonly mount: PullRequestCodeViewMount;
  readonly handlers: () => PluginRuntimeHandlers;
}) {
  const sent: PluginRuntimeInbound[] = [];
  const host = createPluginRuntimeHost({
    mount: input.mount,
    theme: "light",
    locale: "en",
    handlers: input.handlers,
    send: (message) => sent.push(message),
    onState: () => {},
  });
  const request = (id: number, method: string, params: unknown) =>
    host.receive(JSON.stringify({ _tag: "request", id, method, params }));
  const responses = () => sent.flatMap((message) => (message._tag === "response" ? [message] : []));
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { host, sent, request, responses, settle };
}

describe("plugin runtime host permissions", () => {
  it("refuses a thread read when the mount carries no feature scope, before any handler runs", async () => {
    const calls: Calls = [];
    const { request, responses, settle } = page({
      mount: mount({ featureContext: null }),
      handlers: () => recordingHandlers(calls),
    });
    request(1, "feature.read", { operation, input: 1 });
    await settle();
    expect(responses()).toEqual([
      { _tag: "response", id: 1, result: { ok: false, code: "forbidden" } },
    ]);
    expect(calls).toEqual([]);
  });

  it("refuses an operation that differs from the offered one in any identifying field", async () => {
    const calls: Calls = [];
    const { request, responses, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers(calls),
    });
    const variants: ReadonlyArray<PluginRuntimeOperation> = [
      { ...operation, pluginId: "t3/other" },
      { ...operation, releaseId: "r2" },
      { ...operation, hostApiVersion: "2" },
      { ...operation, localId: "other" },
      { ...operation, version: "2" },
      { ...operation, scope: "project" },
    ];
    variants.forEach((variant, index) =>
      request(index, "feature.read", { operation: variant, input: index }),
    );
    await settle();
    expect(responses().map((response) => response.result)).toEqual(
      variants.map(() => ({ ok: false, code: "forbidden" })),
    );
    expect(calls).toEqual([]);
  });

  it("rejects an operation asking for more than read access as malformed", async () => {
    const calls: Calls = [];
    const { request, responses, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers(calls),
    });
    request(1, "feature.read", { operation: { ...operation, access: "write" }, input: 1 });
    await settle();
    expect(responses()[0]?.result).toEqual({ ok: false, code: "invalid-input" });
    expect(calls).toEqual([]);
  });

  it("passes project queries through only when the mount may query project code", async () => {
    const denied: Calls = [];
    const closed = page({ mount: mount(), handlers: () => recordingHandlers(denied) });
    closed.request(1, "projectCode.query", { input: { operation: "search", text: "x" } });
    await closed.settle();
    expect(closed.responses()[0]?.result).toEqual({ ok: false, code: "forbidden" });
    expect(denied).toEqual([]);

    const allowed: Calls = [];
    const open = page({
      mount: mount({ canQueryProjectCode: true }),
      handlers: () => recordingHandlers(allowed),
    });
    open.request(1, "projectCode.query", { input: { operation: "search", text: "x" } });
    await open.settle();
    expect(open.responses()[0]?.result).toEqual({ ok: true, value: "x" });
    expect(allowed).toEqual([
      { method: "projectCode.query", params: { input: { operation: "search", text: "x" } } },
    ]);
  });

  it("keeps the scope it was mounted with when the page asks to be mounted again", () => {
    const original = mount();
    const { host, sent } = page({ mount: original, handlers: () => recordingHandlers([]) });
    host.receive(JSON.stringify({ _tag: "ready" }));
    host.receive(JSON.stringify({ _tag: "ready" }));
    const mounts = sent.flatMap((message) => (message._tag === "mount" ? [message.mount] : []));
    expect(mounts).toEqual([original, original]);
  });

  it("answers each request with the handlers current at that request", async () => {
    const first: Calls = [];
    const second: Calls = [];
    let current = recordingHandlers(first);
    const { request, settle } = page({ mount: mount(), handlers: () => current });
    request(1, "pullRequest.readRevisionFile", { path: "src/a.ts" });
    current = recordingHandlers(second);
    request(2, "pullRequest.readRevisionFile", { path: "src/a.ts" });
    await settle();
    expect(first.length).toBe(1);
    expect(second.length).toBe(1);
  });

  it("replaces a late answer with cancelled once the page cancels it", async () => {
    let release: (value: unknown) => void = () => {};
    const { host, request, responses, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers([], () => new Promise((resolve) => (release = resolve))),
    });
    request(7, "feature.read", { operation, input: 1 });
    host.receive(JSON.stringify({ _tag: "cancel", id: 7 }));
    release({ ok: true, value: "stale" });
    await settle();
    expect(responses()).toEqual([
      { _tag: "response", id: 7, result: { ok: false, code: "cancelled" } },
    ]);
  });

  it("reports a failed handler as unavailable without its error", async () => {
    const { request, responses, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers([], () => Promise.reject(new Error("secret path"))),
    });
    request(1, "feature.read", { operation, input: 1 });
    await settle();
    expect(responses()[0]?.result).toEqual({ ok: false, code: "unavailable" });
  });

  it("ignores a reused id while it is in flight and bounds concurrent work", async () => {
    const calls: Calls = [];
    const { request, responses, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers(calls, () => new Promise(() => {})),
    });
    request(0, "feature.read", { operation, input: 1 });
    request(0, "feature.read", { operation, input: 2 });
    for (let id = 1; id < 32; id++) request(id, "feature.read", { operation, input: id });
    request(32, "feature.read", { operation, input: 32 });
    await settle();
    expect(calls.length).toBe(32);
    expect(responses()).toEqual([
      { _tag: "response", id: 32, result: { ok: false, code: "busy" } },
    ]);
  });

  it("does nothing for a page once disposed", async () => {
    const calls: Calls = [];
    const { host, sent, request, settle } = page({
      mount: mount(),
      handlers: () => recordingHandlers(calls),
    });
    host.dispose();
    host.receive(JSON.stringify({ _tag: "ready" }));
    request(1, "feature.read", { operation, input: 1 });
    await settle();
    expect(sent).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("pull request code view stale scope", () => {
  const codeViewHost = (
    overrides: Partial<PullRequestCodeViewHost> = {},
  ): PullRequestCodeViewHost => ({
    isShown: () => true,
    commitOid: null,
    headOid: "a".repeat(40),
    readChangedFile: async () => ({ text: "x\n", newObjectId: undefined }),
    reveal: async () => "accepted",
    projectCode: { freshness: false, affected: false, query: async () => ({ ok: true, value: 1 }) },
    readFeature: async () => ({ ok: false, code: "forbidden" }),
    ...overrides,
  });

  it("does not reveal a location for a view that has already left", async () => {
    const reveals: unknown[] = [];
    const handlers = pullRequestCodeViewHandlers(
      codeViewHost({
        reveal: async (path) => {
          reveals.push(path);
          return "accepted";
        },
      }),
    );
    const left = new AbortController();
    left.abort();
    expect(
      await handlers["pullRequest.revealLocation"]!({ path: "src/a.ts" }, left.signal),
    ).toEqual({ status: "stale" });
    expect(reveals).toEqual([]);
  });

  it("drops file contents that arrive after the view left", async () => {
    const left = new AbortController();
    const handlers = pullRequestCodeViewHandlers(
      codeViewHost({
        readChangedFile: async () => {
          left.abort();
          return { text: "late\n", newObjectId: undefined };
        },
      }),
    );
    expect(
      await handlers["pullRequest.readRevisionFile"]!({ path: "src/a.ts" }, left.signal),
    ).toEqual({ status: "inactive" });
  });

  it("refuses project queries the server cannot answer before asking it", async () => {
    const queries: unknown[] = [];
    const handlers = pullRequestCodeViewHandlers(
      codeViewHost({
        projectCode: {
          freshness: false,
          affected: false,
          query: async (query) => {
            queries.push(query);
            return { ok: true, value: 1 };
          },
        },
      }),
    );
    const signal = new AbortController().signal;
    expect(
      await handlers["projectCode.query"]!({ input: { operation: "freshness" } }, signal),
    ).toEqual({ ok: false, code: "incompatible" });
    expect(await handlers["projectCode.query"]!({ input: { operation: "nope" } }, signal)).toEqual({
      ok: false,
      code: "invalid-input",
    });
    expect(queries).toEqual([]);
  });

  it("mounts a mobile code view with no thread scope and the permission it was given", () => {
    const base = {
      contributionId: "t3/example/view",
      environmentId: "env",
      url: undefined,
      headOid: null,
      commitOid: null,
      files: [
        {
          path: "gone.ts",
          previousPath: null,
          changeType: "deleted" as const,
          additions: 0,
          deletions: 3,
        },
      ],
      hasMoreFiles: false,
      reviewThreads: [],
      reviewThreadsTruncated: false,
    };
    const closed = pullRequestCodeViewMount({ ...base, canQueryProjectCode: false });
    const open = pullRequestCodeViewMount({ ...base, canQueryProjectCode: true });
    expect(closed.featureContext).toBeNull();
    expect(open.featureContext).toBeNull();
    expect(closed.canQueryProjectCode).toBe(false);
    expect(open.canQueryProjectCode).toBe(true);
    expect(closed.props.url).toBe("");
    expect(closed.props.files[0]?.pathSide).toBe("left");
  });
});

class InternalFailure extends Schema.TaggedError<InternalFailure>()("InternalFailure", {
  message: Schema.String,
}) {}

describe("project code read permission", () => {
  const run = (input: {
    readonly atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
    readonly permitted: () => boolean;
    readonly signal?: AbortSignal;
  }) =>
    readProjectCodeForCodeView({
      registry: AtomRegistry.make(),
      atom: input.atom,
      signal: input.signal ?? new AbortController().signal,
      permitted: input.permitted,
      describe: () => "described",
    });

  it("refuses without evaluating the query when read permission is missing", async () => {
    let evaluated = 0;
    const atom = Atom.make(Effect.sync(() => ++evaluated));
    expect(await run({ atom, permitted: () => false })).toEqual({ ok: false, code: "forbidden" });
    expect(evaluated).toBe(0);
  });

  it("refuses an answer when permission is revoked while the query runs", async () => {
    let permitted = true;
    const atom = Atom.make(
      Effect.sync(() => {
        permitted = false;
        return "secret";
      }),
    );
    expect(await run({ atom, permitted: () => permitted })).toEqual({
      ok: false,
      code: "forbidden",
    });
  });

  it("returns cancelled for a view that already left", async () => {
    let evaluated = 0;
    const left = new AbortController();
    left.abort();
    const atom = Atom.make(Effect.sync(() => ++evaluated));
    expect(await run({ atom, permitted: () => true, signal: left.signal })).toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(evaluated).toBe(0);
  });

  it("answers a permitted query", async () => {
    const atom = Atom.make(Effect.succeed({ matches: 2 }));
    expect(await run({ atom, permitted: () => true })).toEqual({ ok: true, value: { matches: 2 } });
  });

  it("maps a server authorization failure to forbidden", async () => {
    const atom = Atom.make(
      Effect.fail(
        new EnvironmentAuthorizationError({
          message: "missing scope",
          requiredScope: "orchestration:read",
        }),
      ),
    );
    expect(await run({ atom, permitted: () => true })).toEqual({ ok: false, code: "forbidden" });
  });

  it("maps plugin failures by kind and hides other errors", async () => {
    const pluginFailure = (kind: string) =>
      Atom.make(Effect.fail(Object.assign(new Error("raw"), { pluginFailure: kind })));
    expect(await run({ atom: pluginFailure("timed-out"), permitted: () => true })).toEqual({
      ok: false,
      code: "deadline",
      message: "described",
    });
    expect(await run({ atom: pluginFailure("crashed"), permitted: () => true })).toEqual({
      ok: false,
      code: "unavailable",
      message: "described",
    });
    expect(
      await run({
        atom: Atom.make(Effect.fail(new InternalFailure({ message: "internal detail" }))),
        permitted: () => true,
      }),
    ).toEqual({ ok: false, code: "unavailable" });
  });
});

describe("view mount permissions", () => {
  const owner = { environmentId: "env", projectId: "p", threadId: "t" };
  const identity = { pluginId: "t3/linked-items", releaseId: "r1", hostApiVersion: "1" };
  const context = (overrides: Partial<FeatureBridgeContext> = {}): FeatureBridgeContext => ({
    owner,
    config: {
      environment: { environmentId: "env" },
      featurePlugins: [
        {
          ...identity,
          available: true,
          generation: "g1",
          operations: [{ localId: "graph", version: "1", scope: "thread", access: "read" }],
        },
      ] as unknown as FeatureBridgeContext["config"]["featurePlugins"],
    },
    canRead: true,
    canReadFiles: false,
    canOperate: false,
    ...overrides,
  });
  const viewMount = (feature?: FeatureBridgeContext): ViewMount => ({
    surface: "view",
    view: "thread.linked-items",
    scope: owner,
    data: { items: [] },
    admitted: [{ pluginId: identity.pluginId, releaseId: identity.releaseId }],
    ...(feature ? { feature } : {}),
  });
  const invoke = (scope: unknown) => ({
    identity,
    operation: { localId: "graph", version: "1", scope: "thread", access: "read" },
    input: null,
    scope,
  });
  const drive = (mounted: ViewMount, current: () => FeatureBridgeContext | null) => {
    const reads: unknown[] = [];
    const sent: PluginRuntimeInbound[] = [];
    const host = createPluginRuntimeHost({
      mount: mounted,
      theme: "light",
      locale: "en",
      handlers: () => ({
        "feature.invoke": (params, signal) =>
          answerFeatureInvoke(current(), params, signal, async (input, generation) => {
            reads.push([input.scope, generation]);
            return { ok: true, value: "answer" };
          }),
        "pullRequest.readRevisionFile": async () => ({ status: "ok", revision: null, text: "x" }),
      }),
      send: (message) => sent.push(message),
      onState: () => {},
    });
    const request = (id: number, method: string, params: unknown) =>
      host.receive(JSON.stringify({ _tag: "request", id, method, params }));
    const answers = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
      // Answers arrive as each request settles; compare them in request order.
      return sent
        .flatMap((message) => (message._tag === "response" ? [message] : []))
        .sort((left, right) => left.id - right.id)
        .map(({ result }) => result);
    };
    return { request, answers, reads };
  };

  it("refuses another surface's methods and every read when the view carries no feature scope", async () => {
    const page = drive(viewMount(), () => context());
    page.request(0, "pullRequest.readRevisionFile", { path: "a" });
    page.request(1, "feature.invoke", invoke({ ...owner }));
    expect(await page.answers()).toEqual([
      { ok: false, code: "forbidden" },
      { ok: false, code: "forbidden" },
    ]);
    expect(page.reads).toEqual([]);
  });

  it("reads only in the owner's thread and refuses another thread or project", async () => {
    const page = drive(viewMount(context()), () => context());
    page.request(0, "feature.invoke", invoke({ ...owner }));
    page.request(1, "feature.invoke", invoke({ ...owner, threadId: "other" }));
    page.request(2, "feature.invoke", invoke({ ...owner, projectId: "q" }));
    expect(await page.answers()).toEqual([
      { ok: true, value: "answer" },
      { ok: false, code: "invalid-scope", retryable: false },
      { ok: false, code: "invalid-scope", retryable: false },
    ]);
    expect(page.reads).toEqual([[{ ...owner }, "g1"]]);
  });

  it("checks each read against the host's current grant and release, not the one it mounted with", async () => {
    let current: FeatureBridgeContext | null = context();
    const page = drive(viewMount(context()), () => current);
    current = context({ canRead: false });
    page.request(0, "feature.invoke", invoke({ ...owner }));
    current = context({
      config: {
        environment: { environmentId: "env" },
        featurePlugins: [
          { ...identity, releaseId: "r2", available: true, generation: "g2", operations: [] },
        ] as unknown as FeatureBridgeContext["config"]["featurePlugins"],
      },
    });
    page.request(1, "feature.invoke", invoke({ ...owner }));
    current = null;
    page.request(2, "feature.invoke", invoke({ ...owner }));
    expect(await page.answers()).toEqual([
      { ok: false, code: "forbidden", retryable: false },
      { ok: false, code: "incompatible", retryable: false },
      { ok: false, code: "cancelled", retryable: false },
    ]);
    expect(page.reads).toEqual([]);
  });
});
