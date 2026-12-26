import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it, rs } from "@rstest/core";

import { makeThreadProjectionFixture } from "~/test-fixtures";
import { createPageRequestAction, type PluginPageActionHost } from "./pluginPageActions";
import {
  revealProjectRuntimeRequest,
  type ProjectRuntimeRequestIo,
  type RuntimeRequestFocusController,
  type RuntimeRequestSession,
} from "./workspaceRuntimeRequests";

const environmentId = EnvironmentId.make("page-env");
const projectId = ProjectId.make("page-project");
const otherProjectId = ProjectId.make("other-project");
const owner = ThreadId.make("owner");
const sibling = ThreadId.make("sibling");
const pageThread = ThreadId.make("page-thread");
const wanted = RuntimeRequestId.make("wanted");
const earlier = RuntimeRequestId.make("earlier");
const entry = { pluginId: "fixture/plugin", releaseId: "fixture-release" };

function pending(id: RuntimeRequestId): OrchestrationV2RuntimeRequest {
  return {
    id,
    nodeId: NodeId.make(`node-${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    resolvedAt: null,
  };
}

function liveThread(
  threadId: ThreadId,
  requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  project = projectId,
): EnvironmentThreadState {
  const projection = makeThreadProjectionFixture();
  return {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some({
      ...projection,
      thread: { ...projection.thread, id: threadId, projectId: project },
      runtimeRequests: [...requests],
    }),
  };
}

function setup() {
  rs.stubGlobal("CSS", { escape: (value: string) => value });
  const config = {
    environment: { environmentId },
    featurePlugins: [
      {
        ...entry,
        available: true,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "g1",
      },
    ],
  } as unknown as ServerConfig;
  const session = { initialConfig: Effect.succeed(config) } as unknown as RuntimeRequestSession;
  const membership = new Map<ThreadId, ProjectId>([
    [owner, projectId],
    [sibling, projectId],
    [pageThread, projectId],
  ]);
  const states = new Map<ThreadId, EnvironmentThreadState>([
    [owner, liveThread(owner, [pending(earlier), pending(wanted)])],
    // The same request ID on another thread in the project must not be chosen.
    [sibling, liveThread(sibling, [pending(wanted)])],
  ]);
  const membershipReads: ThreadId[][] = [];
  const held: ScopedThreadRef[] = [];
  const released: ScopedThreadRef[] = [];
  let ownerLoad: Promise<void> | undefined;
  const ownerUpdate = Promise.withResolvers<EnvironmentThreadState>();
  const io: ProjectRuntimeRequestIo = {
    limit: "300 millis",
    membership: (_environmentId, threadIds) =>
      Effect.sync(() => {
        membershipReads.push([...threadIds]);
        return Object.fromEntries(
          threadIds.map((threadId) => [threadId, { projectId: membership.get(threadId) ?? null }]),
        );
      }),
    holdOwner: (target) => {
      held.push(target);
      return () => void released.push(target);
    },
    owner: (target) => states.get(target.threadId) ?? EMPTY_ENVIRONMENT_THREAD_STATE,
    ownerChanges: (target) =>
      Stream.concat(
        Stream.fromEffect(
          Effect.promise(async () => {
            await ownerLoad;
            return states.get(target.threadId) ?? EMPTY_ENVIRONMENT_THREAD_STATE;
          }),
        ),
        // Live detail stays open for updates after the first state.
        Stream.fromEffect(Effect.promise(() => ownerUpdate.promise)),
      ),
  };
  const mainDocument = { title: "main" } as Document;
  const view = { document: mainDocument } as Window;
  const page = { current: true, atOrigin: true };
  const routes: ScopedThreadRef[] = [];
  const backs: ScopedThreadRef[] = [];
  let routed: ScopedThreadRef | null = null;
  const popouts = new Map<ThreadId, Window>();
  const revealedPopouts: ScopedThreadRef[] = [];
  const focus = rs.fn<RuntimeRequestFocusController>();
  const reportUnavailable = rs.fn();
  const prepared: ScopedThreadRef[] = [];
  const navigation = { current: null as AbortController | null };
  let focusController: AbortController | null = null;
  let readable = true;
  let connected = true;
  const host: PluginPageActionHost = {
    environmentId,
    projectId,
    sourceThreadId: pageThread,
    entry,
    generation: "g1",
    view,
    navigation: () => navigation,
    startFocus: () => {
      focusController?.abort();
      const controller = new AbortController();
      focusController = controller;
      return { signal: controller.signal, finish: () => undefined };
    },
    hostIsCurrent: () => true,
    canRead: () => readable,
    pageIsCurrent: () => page.current,
    readSession: () => (connected ? session : null),
    threadRoute: (target) => {
      const atOrigin = page.atOrigin;
      return {
        reveal: () => {
          routes.push(target);
          routed = target;
          page.current = false;
          page.atOrigin = false;
        },
        atOrigin: () => atOrigin && page.atOrigin,
        isCurrent: () => routed === target,
        back: () => {
          backs.push(target);
          routed = null;
        },
      };
    },
    popout: (target) => popouts.get(target.threadId),
    revealPopout: (target) => {
      revealedPopouts.push(target);
    },
    prepareThread: (target) => {
      prepared.push(target);
    },
    focus,
    reportUnavailable,
    loadRequest: (input) => revealProjectRuntimeRequest(input, io),
  };
  const open = createPageRequestAction(host);
  const target = scopeThreadRef(environmentId, owner);
  return {
    host,
    open,
    request: (threadId = owner, requestId: string = wanted) =>
      open({ kind: "runtime-request", environmentId, threadId, requestId, projectId }),
    target,
    page,
    routes,
    backs,
    popouts,
    revealedPopouts,
    focus,
    reportUnavailable,
    prepared,
    states,
    membership,
    membershipReads,
    held,
    released,
    mainDocument,
    navigation,
    lifecycle: (call = 0) => focus.mock.calls[call]![2],
    focusCall: (call = 0) => focus.mock.calls[call]!,
    revoke: () => {
      readable = false;
    },
    disconnect: () => {
      connected = false;
    },
    delayOwner: () => {
      const load = Promise.withResolvers<void>();
      ownerLoad = load.promise;
      return load.resolve;
    },
    updateOwner: (state: EnvironmentThreadState) => {
      states.set(owner, state);
      ownerUpdate.resolve(state);
    },
    leaveRoute: () => {
      routed = null;
    },
    [Symbol.dispose]: () => rs.unstubAllGlobals(),
  };
}

async function settled() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("project page request travel", () => {
  it("opens the exact request in its owner's thread and completes only on focus there", async () => {
    using fixture = setup();
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());

    expect(fixture.membershipReads).toEqual([
      [pageThread, owner],
      [pageThread, owner],
    ]);
    expect(fixture.held).toEqual([fixture.target]);
    expect(fixture.prepared).toEqual([fixture.target]);
    expect(fixture.routes).toEqual([fixture.target]);
    const [focusTarget, document] = fixture.focusCall();
    expect(document).toBe(fixture.mainDocument);
    expect(focusTarget).toEqual({
      area: "conversation",
      selector: `[data-chat-thread-key="${scopedThreadKey(fixture.target)}"] [data-runtime-request-id="${wanted}"]`,
      reveal: true,
    });
    // The page has unmounted; the routed entry it pushed keeps the request available.
    expect(fixture.lifecycle().isAvailable()).toBe(true);
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(fixture.navigation.current).toBeNull();
    expect(fixture.backs).toEqual([]);
  });

  it("refuses an owner outside the page's project without loading or opening it", async () => {
    using fixture = setup();
    fixture.membership.set(owner, otherProjectId);

    await expect(fixture.request()).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.held).toEqual([]);
    expect(fixture.routes).toEqual([]);
    expect(fixture.focus).not.toHaveBeenCalled();
  });

  it("checks the page thread and another project's owner against their own projects", async () => {
    using fixture = setup();
    fixture.membership.set(owner, otherProjectId);
    fixture.states.set(owner, liveThread(owner, [pending(wanted)], otherProjectId));
    const open = createPageRequestAction({
      ...fixture.host,
      projectId: otherProjectId,
      sourceProjectId: projectId,
    });
    const request = {
      kind: "runtime-request",
      environmentId,
      projectId: otherProjectId,
      threadId: owner,
      requestId: wanted,
    } as const;
    fixture.membership.set(pageThread, otherProjectId);
    await expect(open(request)).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.routes).toEqual([]);
    fixture.membership.set(pageThread, projectId);
    const result = open(request);
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
  });

  it("refuses when the page thread scope belongs to another project", async () => {
    using fixture = setup();
    fixture.membership.set(pageThread, otherProjectId);

    await expect(fixture.request()).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.routes).toEqual([]);
  });

  it("refuses an owner whose loaded detail names another project", async () => {
    using fixture = setup();
    fixture.states.set(owner, liveThread(owner, [pending(wanted)], otherProjectId));

    await expect(fixture.request()).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.routes).toEqual([]);
  });

  it("refuses another environment or project without any read", async () => {
    using fixture = setup();
    await expect(
      fixture.open({
        kind: "runtime-request",
        environmentId: "elsewhere",
        threadId: owner,
        requestId: wanted,
      }),
    ).resolves.toEqual({ status: "refused", reason: "scope-mismatch" });
    await expect(
      fixture.open({
        kind: "runtime-request",
        environmentId,
        threadId: owner,
        requestId: wanted,
        projectId: otherProjectId,
      }),
    ).resolves.toEqual({ status: "refused", reason: "scope-mismatch" });
    fixture.revoke();
    await expect(fixture.request()).resolves.toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    expect(fixture.membershipReads).toEqual([]);
  });

  it("waits for a request that a retained copy of the thread does not have yet", async () => {
    using fixture = setup();
    fixture.states.set(owner, liveThread(owner, [pending(earlier)]));
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.held).toHaveLength(1));
    await settled();
    fixture.updateOwner(liveThread(owner, [pending(earlier), pending(wanted)]));
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
  });

  it("opens a pending request whose thread starts catching up during the last project check", async () => {
    using fixture = setup();
    const read = fixture.membership.get.bind(fixture.membership);
    using _reads = rs.spyOn(fixture.membership, "get").mockImplementation((threadId) => {
      // The second check runs after the retained copy has shown the pending request.
      if (fixture.membershipReads.length === 2)
        fixture.states.set(owner, {
          ...liveThread(owner, [pending(wanted)]),
          status: "synchronizing",
        });
      return read(threadId);
    });
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.membershipReads).toHaveLength(2));
    await settled();
    expect(fixture.routes).toEqual([]);
    fixture.updateOwner(liveThread(owner, [pending(wanted)]));
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
  });

  it("keeps a pending request available while its thread catches up", async () => {
    using fixture = setup();
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    fixture.states.set(owner, {
      ...liveThread(owner, [pending(wanted)]),
      status: "synchronizing",
    });
    expect(fixture.lifecycle().isAvailable()).toBe(true);
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
  });

  it("refuses an answered request at once without selecting another one", async () => {
    using fixture = setup();
    fixture.states.set(
      owner,
      liveThread(owner, [pending(earlier), { ...pending(wanted), status: "resolved" }]),
    );

    await expect(fixture.request()).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.routes).toEqual([]);
  });

  it.each([
    ["the page was left", "inactive"],
    ["the environment disconnected", "inactive"],
    ["read access was revoked", "permission-denied"],
  ] as const)("refuses a late owner load when %s", async (change, reason) => {
    using fixture = setup();
    const load = fixture.delayOwner();
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.held).toHaveLength(1));
    if (change === "the environment disconnected") fixture.disconnect();
    else if (change === "read access was revoked") fixture.revoke();
    else {
      fixture.page.current = false;
      fixture.page.atOrigin = false;
    }
    load();

    await expect(result).resolves.toEqual({ status: "refused", reason });
    expect(fixture.routes).toEqual([]);
    expect(fixture.backs).toEqual([]);
    expect(fixture.reportUnavailable).not.toHaveBeenCalled();
  });

  it("lets a newer request replace a pending lookup and opens only the newer owner", async () => {
    using fixture = setup();
    const load = fixture.delayOwner();
    const first = fixture.request();
    await rs.waitFor(() => expect(fixture.held).toHaveLength(1));
    const second = fixture.request(sibling);
    load();

    await expect(first).resolves.toEqual({ status: "refused", reason: "inactive" });
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    const siblingRef = scopeThreadRef(environmentId, sibling);
    expect(fixture.routes).toEqual([siblingRef]);
    expect(fixture.focusCall()[0].selector).toBe(
      `[data-chat-thread-key="${scopedThreadKey(siblingRef)}"] [data-runtime-request-id="${wanted}"]`,
    );
    fixture.lifecycle().onSettled("focused");
    await expect(second).resolves.toEqual({ status: "completed" });
  });

  it.each(["resolves", "moves", "is deleted"] as const)(
    "returns to the page when the request %s while its owner opens",
    async (change) => {
      using fixture = setup();
      const result = fixture.request();
      await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
      fixture.states.set(
        owner,
        change === "is deleted"
          ? { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" }
          : change === "moves"
            ? liveThread(owner, [pending(wanted)], otherProjectId)
            : liveThread(owner, [pending(earlier)]),
      );

      expect(fixture.lifecycle().isAvailable()).toBe(false);
      fixture.lifecycle().onSettled("unavailable");
      await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
      expect(fixture.backs).toEqual([fixture.target]);
      expect(fixture.reportUnavailable).toHaveBeenCalledOnce();
    },
  );

  it("holds the newly loaded owner until the focus phase settles", async () => {
    using fixture = setup();
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    expect(fixture.released).toEqual([]);
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(fixture.released).toEqual([fixture.target]);
  });

  it("leaves a later navigation by the user in place when focus fails", async () => {
    using fixture = setup();
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    fixture.leaveRoute();

    fixture.lifecycle().onSettled("unavailable");
    await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.backs).toEqual([]);
    expect(fixture.reportUnavailable).not.toHaveBeenCalled();
  });

  it("opens a popped-out owner in its window and leaves focus there", async () => {
    using fixture = setup();
    const popoutDocument = { title: "pop-out" } as Document;
    fixture.popouts.set(owner, { document: popoutDocument } as Window);
    const result = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());

    expect(fixture.revealedPopouts).toEqual([fixture.target]);
    expect(fixture.routes).toEqual([]);
    expect(fixture.prepared).toEqual([]);
    expect(fixture.focusCall()[1]).toBe(popoutDocument);
    fixture.lifecycle().onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed", returnFocus: false });
  });

  it("does not steal focus back for a pop-out request replaced by a newer one", async () => {
    using fixture = setup();
    fixture.popouts.set(owner, { document: { title: "pop-out" } as Document } as Window);
    const first = fixture.request();
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledOnce());
    const second = fixture.request(sibling);

    await expect(first).resolves.toEqual({ status: "refused", reason: "inactive" });
    await rs.waitFor(() => expect(fixture.focus).toHaveBeenCalledTimes(2));
    fixture.lifecycle(0).onSettled("unavailable");
    expect(fixture.reportUnavailable).not.toHaveBeenCalled();
    fixture.lifecycle(1).onSettled("focused");
    await expect(second).resolves.toEqual({ status: "completed" });
    await settled();
    expect(fixture.backs).toEqual([]);
  });
});
