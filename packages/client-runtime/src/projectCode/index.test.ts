import { describe, expect, it } from "effect-rstest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectCodeError,
  ProjectCodeQueryInput,
  ProjectFileHistoryInput,
} from "@t3tools/contracts/projectCode";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { rs } from "@rstest/core";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createProjectCodeAtoms, needsCodePlugin, projectCodeIndexBadge } from "./index.ts";

rs.mock("../state/session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const target = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("code-environment"),
  label: "Code environment",
  httpBaseUrl: "https://code.example.test",
  wsBaseUrl: "wss://code.example.test",
});
const input: ProjectCodeQueryInput = {
  projectId: ProjectId.make("project"),
  query: { operation: "symbols", filePath: "src/index.ts" },
};
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [...scopes],
  permissions: [...scopes],
});

const setup = Effect.fn("TestProjectCode.setup")(function* (
  projectCode = true,
  queryFailure?: ProjectCodeError,
  generation?: () => number,
  states: Array<"indexing" | "partial"> = [],
) {
  const requests: ProjectCodeQueryInput[] = [];
  const historyRequests: ProjectFileHistoryInput[] = [];
  const rpcSession = {
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          projectCode,
          projectCodeFileHistory: true,
        },
      },
    } as unknown as ServerConfig),
    client: {
      [WS_METHODS.projectCodeFileHistory]: (request: ProjectFileHistoryInput) =>
        Effect.sync(() => {
          historyRequests.push(request);
          return { path: request.path };
        }),
      [WS_METHODS.projectCodeQuery]: (request: ProjectCodeQueryInput) =>
        Effect.sync(() => {
          requests.push(request);
          const state = states.shift();
          return {
            operation: request.query.operation,
            ...(state && { index: { state, generation: requests.length } }),
            ...(generation && { index: { generation: generation() } }),
          };
        }).pipe(
          Effect.andThen((reply) =>
            queryFailure ? Effect.fail(queryFailure) : Effect.succeed(reply),
          ),
        ),
    },
  } as unknown as RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(rpcSession)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    setDiscoveredRoutes: () => Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return {
    atoms: createProjectCodeAtoms(runtime),
    registry,
    requests,
    historyRequests,
  };
});

describe("project code atoms", () => {
  it.effect("explains a plugin failure and leaves a built-in failure as it was", () =>
    Effect.gen(function* () {
      const builtIn = { _tag: "analysis-failed", path: "/a", reason: "worker-failed" } as const;
      const fail = Effect.fnUntraced(function* (failure: ProjectCodeError) {
        const { atoms, registry } = yield* setup(true, failure);
        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session([AuthFilesystemReadScope])),
        );
        const query = atoms.query({ environmentId: target.environmentId, input });
        return yield* Effect.flip(AtomRegistry.getResult(registry, query));
      });
      expect(yield* fail(builtIn)).toEqual(builtIn);
      const settingsProblem = "Cannot read intelligence.json.";
      expect(errorDisplayMessage(yield* fail({ ...builtIn, settingsProblem }))).toBe(
        settingsProblem,
      );
      const error = yield* fail({
        ...builtIn,
        plugin: { id: "example/code", failure: "too-large" },
      });
      expect(errorDisplayMessage(error)).toBe(
        "Code search with example/code found too much to return at once. Try a narrower search.",
      );
      const missing = yield* fail({
        ...builtIn,
        plugin: { id: "example/code", failure: "not-installed" },
      });
      expect(errorDisplayMessage(missing)).toContain("example/code is not installed");
      expect(needsCodePlugin(missing)).toBe(true);
      expect(needsCodePlugin(error)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("queries with the filesystem read grant and refuses without it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { atoms, registry, requests } = yield* setup();
        registry.set(sessions(target.environmentId), AsyncResult.success(session([])));
        expect(registry.get(atoms.query.permissionAtom(target.environmentId))).toBe(false);
        const denied = atoms.query({ environmentId: target.environmentId, input });
        const deniedResult = yield* AtomRegistry.getResult(registry, denied, {
          suspendOnWaiting: true,
        }).pipe(Effect.flip);
        expect(deniedResult).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
        expect(requests).toEqual([]);

        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session([AuthFilesystemReadScope])),
        );
        expect(registry.get(atoms.query.permissionAtom(target.environmentId))).toBe(true);
        registry.refresh(denied);
        const allowed = yield* AtomRegistry.getResult(registry, denied, {
          suspendOnWaiting: true,
        });
        expect(allowed).toEqual({ operation: "symbols" });
        expect(requests).toEqual([input]);
      }),
    ),
  );

  it.effect("shows what a search found while the checkout is still being read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { atoms, registry, requests } = yield* setup(true, undefined, undefined, [
          "indexing",
          "indexing",
          "partial",
        ]);
        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session([AuthFilesystemReadScope])),
        );
        const search = atoms.query({
          environmentId: target.environmentId,
          input: { projectId: input.projectId, query: { operation: "search", text: "needle" } },
        });
        const shown: unknown[] = [];
        const unsubscribe = registry.subscribe(search, (result) => {
          if (AsyncResult.isSuccess(result))
            shown.push([result.value.index?.state, result.waiting]);
        });
        const settled = yield* AtomRegistry.getResult(registry, search, { suspendOnWaiting: true });
        unsubscribe();
        expect(settled.index?.state).toBe("partial");
        expect(requests).toHaveLength(3);
        expect(shown).toContainEqual(["indexing", true]);
        expect(shown.at(-1)).toEqual(["partial", false]);
      }),
    ),
  );

  it.effect("stops reading on for a search once a newer one starts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { atoms, registry, requests } = yield* setup(true, undefined, undefined, [
          "indexing",
          "partial",
        ]);
        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session([AuthFilesystemReadScope])),
        );
        const search = (text: string) =>
          atoms.query({
            environmentId: target.environmentId,
            input: { projectId: input.projectId, query: { operation: "search", text } },
          });
        const newer = search("newer");
        const unsubscribe = registry.subscribe(search("older"), (result) => {
          if (AsyncResult.isSuccess(result) && result.waiting) registry.mount(newer);
        });
        yield* AtomRegistry.getResult(registry, search("older"), { suspendOnWaiting: true });
        yield* AtomRegistry.getResult(registry, newer, { suspendOnWaiting: true });
        unsubscribe();
        expect(requests.map(({ query }) => "text" in query && query.text)).toEqual([
          "older",
          "newer",
        ]);
      }),
    ),
  );

  it.effect("refreshes the visible checkout only when a query publishes another generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let generation = 0;
        const { atoms, registry, requests } = yield* setup(true, undefined, () => generation);
        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session([AuthFilesystemReadScope])),
        );
        const environmentId = target.environmentId;
        const badge = atoms.freshness({
          environmentId,
          input: { projectId: input.projectId, query: { operation: "freshness" } },
        });
        const unmount = registry.mount(badge);
        yield* AtomRegistry.getResult(registry, badge);
        generation++;
        const query = atoms.query({ environmentId, input });
        yield* AtomRegistry.getResult(registry, query);
        const current = yield* AtomRegistry.getResult(registry, badge, { suspendOnWaiting: true });
        expect(current.index?.generation).toBe(1);
        registry.refresh(query);
        yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
        expect(requests.map((request) => request.query.operation)).toEqual([
          "freshness",
          "symbols",
          "freshness",
          "symbols",
        ]);
        unmount();
      }),
    ),
  );

  it.effect("reads checkpoints with thread access when code queries are unavailable", () =>
    Effect.gen(function* () {
      const historyInput = { projectId: input.projectId, path: "src/index.ts" };
      for (const canReadThreads of [true, false]) {
        const { atoms, registry, historyRequests } = yield* setup(false);
        registry.set(
          sessions(target.environmentId),
          AsyncResult.success(session(canReadThreads ? [AuthOrchestrationReadScope] : [])),
        );
        const history = atoms.fileHistory({
          environmentId: target.environmentId,
          input: historyInput,
        });
        const result = AtomRegistry.getResult(registry, history, { suspendOnWaiting: true });
        if (canReadThreads) {
          expect(yield* result).toEqual({ path: historyInput.path });
          expect(historyRequests).toEqual([historyInput]);
        } else {
          expect(yield* result.pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
          expect(historyRequests).toEqual([]);
        }
      }
    }).pipe(Effect.scoped),
  );

  it("names the indexed commit only when HEAD has moved past a stale index", () => {
    const index = {
      state: "stale" as const,
      indexedCommit: "abcdef0123456789",
      headCommit: "abcdef0123456789",
      generation: 3,
      indexedAt: 0,
      changedFiles: 2,
      changedPaths: ["a.ts", "b.ts"],
    };
    expect(projectCodeIndexBadge(index).label).toBe("Stale");
    expect(projectCodeIndexBadge({ ...index, headCommit: "1234567890abcdef" }).label).toBe(
      "Stale @abcdef0",
    );
    expect(projectCodeIndexBadge({ ...index, state: "unindexed" }).label).toBe("Not indexed");
    // A server from before index tracking cannot claim the index is ready.
    expect(projectCodeIndexBadge(undefined).label).toBe("Unavailable");
  });
});
