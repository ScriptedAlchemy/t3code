import { describe, expect, it } from "@rstest/core";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SidebarCollectionPolicy } from "@t3tools/plugin-api/ui-collections";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost, type PluginRuntimeHandlers } from "./host.ts";
import {
  decodePluginRuntimeOutbound,
  SIDEBAR_COLLECTION_MAX_THREADS,
  type SidebarCollectionMount,
  type SidebarCollectionRuntimeResult,
} from "./protocol.ts";
import {
  answerSidebarCollection,
  createSidebarCollectionSession,
  mergeSidebarCollections,
  serveSidebarCollection,
  createSidebarCollectionPages,
  type SidebarCollectionArrangement,
  sidebarCollectionThreads,
  withHostPolicyKinds,
} from "./sidebarCollection.ts";

const environmentId = EnvironmentId.make("remote");
const [sample] = previewThreads({
  environmentId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse("2026-06-02T00:00:00.000Z"),
  random: null,
}).map(({ thread }) => thread);
const thread = (id: string, overrides: Partial<NonNullable<typeof sample>> = {}) => ({
  ...sample!,
  id: ThreadId.make(id),
  title: id,
  ...overrides,
});
const key = (id: string, environment: string = environmentId) => `${environment}:${id}`;

const policy = (
  id: string,
  fields: SidebarCollectionPolicy["fields"],
  select: SidebarCollectionPolicy["select"],
  release = { pluginId: "example/rows", releaseId: "v1" },
): SidebarCollectionPolicy => ({ id: `${release.pluginId}/${id}`, ...release, fields, select });
const admitted = [{ pluginId: "example/rows", releaseId: "v1" }];

const NO_HANDLERS: PluginRuntimeHandlers = {};

describe("sidebar collection threads", () => {
  it("lists only the page's own environment, bounded, with the host's policy kinds", () => {
    const other = thread("elsewhere", { environmentId: EnvironmentId.make("laptop") });
    const long = thread("long", { title: "x".repeat(1000) });
    const threads = sidebarCollectionThreads({
      environmentId,
      threads: [thread("a"), other, long],
      protectedKeys: [key("a"), key("a"), key("elsewhere", "laptop"), key("gone")],
      hasUnloadedSettledThreads: false,
    });
    expect(threads.threads.map(({ key }) => key)).toEqual([key("a"), key("long")]);
    expect(threads.threads[1]!.title).toHaveLength(256);
    // A server without policy kinds leaves chat threads to the page's host, as the web sidebar
    // fills them in; a server that names them keeps its own.
    const unnamed = {
      ...threads,
      threads: threads.threads.map((row) => ({ ...row, policy: null })),
    };
    expect(withHostPolicyKinds(unnamed, true).threads.every(({ policy }) => policy !== null)).toBe(
      true,
    );
    expect(withHostPolicyKinds(unnamed, false)).toBe(unnamed);
    // Protection names only listed rows, once.
    expect(threads.protectedKeys).toEqual([key("a")]);
    expect(threads.hasUnloadedSettledThreads).toBe(false);

    const many = Array.from({ length: SIDEBAR_COLLECTION_MAX_THREADS + 1 }, (_, index) =>
      thread(`t${index}`),
    );
    const bounded = sidebarCollectionThreads({
      environmentId,
      threads: many,
      protectedKeys: [],
      hasUnloadedSettledThreads: false,
    });
    expect(bounded.threads).toHaveLength(SIDEBAR_COLLECTION_MAX_THREADS);
    // Rows past the bound are unloaded as far as a policy can tell.
    expect(bounded.hasUnloadedSettledThreads).toBe(true);
  });
});

describe("sidebar collection session", () => {
  const threadsOf = (...ids: string[]) =>
    sidebarCollectionThreads({
      environmentId,
      threads: ids.map((id) => thread(id)),
      protectedKeys: [key("a")],
      hasUnloadedSettledThreads: false,
    });
  const result = (
    revision: number,
    patch: Partial<SidebarCollectionRuntimeResult>,
  ): SidebarCollectionRuntimeResult => ({
    channel: "home",
    revision,
    filtersVisibility: true,
    ordersRows: true,
    hiddenKeys: [],
    orderedKeys: [],
    failedPolicies: [],
    ...patch,
  });

  it("revises only when the threads change and applies only the latest answer", () => {
    const session = createSidebarCollectionSession("home");
    const first = session.next(threadsOf("a", "b", "c"));
    expect(first.revision).toBe(0);
    // Asking again for the same threads keeps the revision, as a repeated render does.
    expect(session.next(threadsOf("a", "b", "c"))).toBe(first);
    const second = session.next(threadsOf("a", "b"));
    expect(second.revision).toBe(1);
    // A late answer for the previous revision is dropped, and so is another list's answer.
    expect(session.accept(result(0, { hiddenKeys: [key("b")] }))).toBeNull();
    expect(session.accept({ ...result(1, {}), channel: "sidebar" })).toBeNull();
    // Rows that revision lacks are ignored, protected rows stay, and order repeats collapse.
    expect(
      session.accept(
        result(1, {
          hiddenKeys: [key("a"), key("b"), key("c")],
          orderedKeys: [key("b"), key("missing"), key("b"), key("a")],
        }),
      ),
    ).toEqual({
      hiddenKeys: new Set([key("b")]),
      orderedKeys: [key("b"), key("a")],
      ordersRows: true,
      filtersVisibility: true,
    });
  });

  it("filters with every environment and lets each environment order its own rows", () => {
    const filtering = {
      hiddenKeys: new Set(["x:1"]),
      orderedKeys: [],
      ordersRows: false,
      filtersVisibility: true,
    };
    // An environment whose ordering policy failed still orders rows, but ranks none of them.
    const failedOrdering = {
      hiddenKeys: new Set<string>(),
      orderedKeys: [],
      ordersRows: true,
      filtersVisibility: false,
    };
    const ordering = {
      hiddenKeys: new Set(["y:1"]),
      orderedKeys: ["y:2"],
      ordersRows: true,
      filtersVisibility: false,
    };
    const later = {
      hiddenKeys: new Set<string>(),
      orderedKeys: ["z:2"],
      ordersRows: true,
      filtersVisibility: false,
    };
    const loaded = (arrangement: SidebarCollectionArrangement | null) => ({
      arrangement,
      hasUnloadedSettledThreads: false,
    });
    expect(mergeSidebarCollections([loaded(null), loaded(null)])).toBeNull();
    expect(
      mergeSidebarCollections([
        loaded(filtering),
        loaded(null),
        loaded(failedOrdering),
        loaded(ordering),
        loaded(later),
      ]),
    ).toEqual({
      hiddenKeys: new Set(["x:1", "y:1"]),
      // A failed or earlier environment never drops a later one's order.
      orderedKeys: ["y:2", "z:2"],
      ordersRows: true,
      filtersVisibility: true,
      uncertainSettledCount: false,
    });
    expect(mergeSidebarCollections([loaded(ordering), loaded(later)])?.filtersVisibility).toBe(
      false,
    );
  });

  it("leaves the settled count uncertain only where a filtering environment has unloaded history", () => {
    const arrangement = (filtersVisibility: boolean) => ({
      hiddenKeys: new Set<string>(),
      orderedKeys: [],
      ordersRows: false,
      filtersVisibility,
    });
    const merged = (
      ...environments: ReadonlyArray<readonly [filters: boolean, unloaded: boolean]>
    ) =>
      mergeSidebarCollections(
        environments.map(([filters, unloaded]) => ({
          arrangement: arrangement(filters),
          hasUnloadedSettledThreads: unloaded,
        })),
      )?.uncertainSettledCount;
    // One environment filters but is fully loaded; another has history but no filter: exact.
    expect(merged([true, false], [false, true])).toBe(false);
    expect(merged([true, true], [false, false])).toBe(true);
    // An environment that has not answered yet filters nothing so far.
    expect(
      mergeSidebarCollections([
        { arrangement: null, hasUnloadedSettledThreads: true },
        { arrangement: arrangement(true), hasUnloadedSettledThreads: false },
      ])?.uncertainSettledCount,
    ).toBe(false);
  });
});

describe("sidebar collection runtime", () => {
  const input = {
    channel: "home",
    revision: 3,
    ...sidebarCollectionThreads({
      environmentId,
      threads: [thread("a"), thread("b"), thread("c")],
      protectedKeys: [key("a")],
      hasUnloadedSettledThreads: false,
    }),
  };

  it("runs only admitted releases' policies and keeps the others' answers when one fails", () => {
    const hide = policy("hide", ["visibility"], ({ threads }) => ({
      hiddenKeys: threads.map(({ key }) => key),
    }));
    const order = policy("order", ["order"], ({ threads }) => ({
      orderedKeys: threads.map(({ key }) => key).toReversed(),
    }));
    const broken = policy("broken", ["visibility"], () => {
      throw new Error("broken");
    });
    // Either would be reported as failed if it ran.
    const foreign = policy(
      "foreign",
      ["visibility"],
      () => {
        throw new Error("foreign");
      },
      { pluginId: "example/other", releaseId: "v1" },
    );
    const { pluginId: _pluginId, ...anonymous } = foreign;
    const unregistered = { ...anonymous, id: "example/rows/anonymous" };
    const answer = answerSidebarCollection(
      input,
      [hide, order, broken, foreign, unregistered],
      admitted,
    );
    expect(answer).toEqual({
      channel: "home",
      revision: 3,
      filtersVisibility: true,
      ordersRows: true,
      // The routed row stays reachable; policies from releases the host did not admit never ran.
      hiddenKeys: [key("b"), key("c")],
      orderedKeys: [key("c"), key("b"), key("a")],
      failedPolicies: ["example/rows/broken"],
    });
    // A release the host did not admit, such as an older one, runs nothing.
    expect(
      answerSidebarCollection(input, [hide], [{ pluginId: "example/rows", releaseId: "v0" }]),
    ).toMatchObject({ hiddenKeys: [], orderedKeys: [], ordersRows: false });
  });

  it("drives a page through the bridge and drops answers from a superseded revision", () => {
    const hideB = policy("hide-b", ["visibility"], ({ threads }) => ({
      hiddenKeys: threads.filter(({ title }) => title === "b").map(({ key }) => key),
    }));
    const session = createSidebarCollectionSession("home");
    const threadsOf = (...ids: string[]) =>
      sidebarCollectionThreads({
        environmentId,
        threads: ids.map((id) => thread(id)),
        protectedKeys: [],
        hasUnloadedSettledThreads: false,
      });
    const mount: SidebarCollectionMount = {
      surface: "sidebar.collection",
      environmentId,
      admitted,
      input: session.next(threadsOf("a", "b")),
    };
    const applied: Array<ReturnType<typeof session.accept>> = [];
    let deliver = true;
    const held: string[] = [];
    const page = createPluginRuntimeClient((message) => {
      const raw = JSON.stringify(message);
      if (deliver) host.receive(raw);
      else held.push(raw);
    });
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => NO_HANDLERS,
      send: (message) => page.receive(JSON.stringify(message)),
      onState: () => {},
      onCollection: (result) => applied.push(session.accept(result)),
    });
    let stop = () => {};
    page.onMount(({ mount: mounted }) => {
      if (mounted.surface === "sidebar.collection")
        stop = serveSidebarCollection(page, mounted, () => [hideB]);
    });
    page.post({ _tag: "ready" });
    expect(applied).toEqual([
      {
        hiddenKeys: new Set([key("b")]),
        orderedKeys: [],
        ordersRows: false,
        filtersVisibility: true,
      },
    ]);

    // The page answers revision 1 late, after the host has already moved on to revision 2.
    deliver = false;
    host.updateCollection(session.next(threadsOf("a", "b", "c")));
    host.updateCollection(session.next(threadsOf("a", "c")));
    deliver = true;
    for (const raw of held) host.receive(raw);
    expect(applied.slice(1)).toEqual([
      null,
      { hiddenKeys: new Set(), orderedKeys: [], ordersRows: false, filtersVisibility: true },
    ]);

    // Once the host leaves the page, nothing more reaches it or comes back.
    stop();
    host.dispose();
    host.updateCollection(session.next(threadsOf("b")));
    expect(applied).toHaveLength(3);
  });

  it("answers the newest threads when the page subscribes after the host sent them", () => {
    const posted: unknown[] = [];
    const page = createPluginRuntimeClient((message) => posted.push(message));
    const newer = { ...input, revision: 4 };
    page.receive(JSON.stringify({ _tag: "collection", input: newer }));
    const mount: SidebarCollectionMount = {
      surface: "sidebar.collection",
      environmentId,
      admitted,
      input,
    };
    serveSidebarCollection(page, mount, () => []);
    expect(posted).toEqual([
      {
        _tag: "collection",
        result: expect.objectContaining({ revision: 4 }),
      },
    ]);
  });

  it("refuses collection answers from other mounts and malformed answers", () => {
    const answers: unknown[] = [];
    const viewHost = createPluginRuntimeHost({
      mount: {
        surface: "view",
        view: "thread.linked-items",
        scope: { environmentId, projectId: null, threadId: null },
        data: { items: [] },
        admitted,
      },
      theme: "light",
      locale: "en",
      handlers: () => NO_HANDLERS,
      send: () => {},
      onState: () => {},
      onCollection: (result) => answers.push(result),
    });
    const answer = answerSidebarCollection(input, [], admitted);
    viewHost.receive(JSON.stringify({ _tag: "collection", result: answer }));
    expect(answers).toEqual([]);
    expect(
      decodePluginRuntimeOutbound(
        JSON.stringify({ _tag: "collection", result: { ...answer, extra: true } }),
      ),
    ).toBeNull();
    expect(
      decodePluginRuntimeOutbound(
        JSON.stringify({
          _tag: "collection",
          result: { ...answer, hiddenKeys: Array(SIDEBAR_COLLECTION_MAX_THREADS + 1).fill("k") },
        }),
      ),
    ).toBeNull();
  });
});

describe("sidebar collection pages shared by lists", () => {
  it("lets the first list host each environment's page and hands it over when that list leaves", () => {
    const pages = createSidebarCollectionPages();
    let notified = 0;
    pages.subscribe(() => notified++);
    const channel = (threadsJson: string) => ({ threadsJson, onArrangement: () => {} });
    pages.set("remote", "home", channel("1"));
    pages.set("remote", "sidebar", channel("1"));
    pages.set("laptop", "sidebar", channel("1"));
    expect(pages.ownedBy("home")).toEqual(["remote"]);
    expect(pages.ownedBy("sidebar")).toEqual(["laptop"]);
    // An unchanged list keeps its place and wakes nobody; a changed one keeps its place too.
    const snapshot = pages.snapshot("remote");
    expect(pages.snapshot("remote")).toBe(snapshot);
    const before = notified;
    pages.set("remote", "home", channel("1"));
    expect(pages.snapshot("remote")).toBe(snapshot);
    expect(notified).toBe(before);
    pages.set("remote", "home", channel("2"));
    expect(pages.snapshot("remote")).not.toBe(snapshot);
    expect(pages.snapshot("remote").get("home")?.threadsJson).toBe("2");
    expect(pages.ownedBy("home")).toEqual(["remote"]);
    // The sidebar takes the page over when the home list leaves, and nobody hosts an empty one.
    pages.remove("remote", "home");
    expect(pages.ownedBy("sidebar")).toEqual(["laptop", "remote"]);
    pages.remove("remote", "sidebar");
    expect(pages.channels("remote").size).toBe(0);
    expect(pages.ownedBy("sidebar")).toEqual(["laptop"]);
  });

  it("answers each list on one page from its own threads, so no list's scope reaches another", () => {
    const hideAll = policy("hide-all", ["visibility"], ({ threads }) => ({
      hiddenKeys: threads.map(({ key }) => key),
    }));
    const threadsFor = (protectedId: string) =>
      sidebarCollectionThreads({
        environmentId,
        threads: [thread("a"), thread("b"), thread("c")],
        protectedKeys: [key(protectedId)],
        hasUnloadedSettledThreads: false,
      });
    const home = createSidebarCollectionSession("home");
    const sidebar = createSidebarCollectionSession("sidebar");
    const sessions = new Map([
      ["home", home],
      ["sidebar", sidebar],
    ]);
    const applied = new Map<string, ReturnType<typeof home.accept>>();
    const mount: SidebarCollectionMount = {
      surface: "sidebar.collection",
      environmentId,
      admitted,
      input: home.next(threadsFor("a")),
    };
    const page = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => NO_HANDLERS,
      send: (message) => page.receive(JSON.stringify(message)),
      onState: () => {},
      onCollection: (result) => {
        const arrangement = sessions.get(result.channel)?.accept(result) ?? null;
        if (arrangement !== null) applied.set(result.channel, arrangement);
      },
    });
    page.onMount(({ mount: mounted }) => {
      if (mounted.surface === "sidebar.collection")
        serveSidebarCollection(page, mounted, () => [hideAll]);
    });
    page.post({ _tag: "ready" });
    host.updateCollection(sidebar.next(threadsFor("c")));
    // Each list keeps the row it protects; neither sees the other's.
    expect([...applied.get("home")!.hiddenKeys].sort()).toEqual([key("b"), key("c")]);
    expect([...applied.get("sidebar")!.hiddenKeys].sort()).toEqual([key("a"), key("b")]);

    // A page that subscribes late answers every list's newest threads, once each.
    const posted: Array<{ readonly channel: string; readonly revision: number }> = [];
    const late = createPluginRuntimeClient((message) => {
      if (message._tag === "collection") posted.push(message.result);
    });
    late.receive(JSON.stringify({ _tag: "collection", input: home.next(threadsFor("b")) }));
    late.receive(JSON.stringify({ _tag: "collection", input: sidebar.next(threadsFor("b")) }));
    serveSidebarCollection(late, mount, () => [hideAll]);
    expect(posted.map(({ channel, revision }) => [channel, revision])).toEqual([
      ["home", 1],
      ["sidebar", 1],
    ]);
  });
});
