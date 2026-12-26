import { expect, it } from "effect-rstest";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationReadScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PluginOperationInput, type ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { defineFeatureOperation, type FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type {
  FakeHost,
  HostRpcHandler,
} from "../../../../packages/client-runtime/testkit/FakeHost";
import { Client, Host, doStep } from "../../../../packages/client-runtime/testkit/story/Actors";
import {
  awaitAtom,
  awaitAtomSuccess,
  make,
  makeAtomRuntime,
  type ClientStoryState,
} from "../../../../packages/client-runtime/testkit/story/Runner";
import { createNativeServerReadBinding } from "./serverReadBinding";

const owner = { environmentId: EnvironmentId.make("environment-a"), projectId: "project-a" };
const initial = { pluginId: "test/context", releaseId: "v1", hostApiVersion: "1" };
const replacement = { ...initial, releaseId: "v2" };
const declaration = { localId: "context", version: "1", scope: "project", access: "read" } as const;
const operation = defineFeatureOperation({
  ...declaration,
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});
const plugin = (identity: FeaturePluginIdentity, generation: string) =>
  ({
    ...identity,
    generation,
    available: true,
    operations: [declaration],
  }) satisfies ServerFeaturePlugin;
const decodeRead = Schema.decodeUnknownSync(PluginOperationInput);

const makeBinding = Effect.fnUntraced(function* (state: ClientStoryState) {
  const runtime = yield* makeAtomRuntime(state);
  const registry = state.atomRegistry;
  const sessions = createEnvironmentSessionAtoms(runtime);
  const server = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: sessions.initialConfigValueAtom,
    omitRefreshedProviders: true,
  });
  const connection = environmentConnectionAtom(runtime, owner.environmentId);
  const config = server.configValueAtom(owner.environmentId);
  let request = 0;
  const bind = createNativeServerReadBinding(runtime, registry, server, () => `read-${++request}`);
  return {
    bind: (identity: FeaturePluginIdentity) =>
      Effect.acquireRelease(
        Effect.sync(() => bind(owner, identity, () => true)),
        (binding) => Effect.sync(binding.dispose),
      ),
    waitForGrant: awaitAtomSuccess(registry, sessions.sessionStateAtom(owner.environmentId)),
    waitForGeneration: (generation: string) =>
      awaitAtom(
        registry,
        config,
        (current) => current?.featurePlugins?.[0]?.generation === generation,
      ),
    getSession: () => {
      const current = AsyncResult.getOrThrow(registry.get(connection));
      return Option.getOrThrow(current?.[1] ?? Option.none());
    },
    getInitialPlugins: () =>
      registry.get(sessions.initialConfigValueAtom(owner.environmentId))?.featurePlugins,
  };
});

function nativeReadStory(
  name: string,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  verify: (
    host: FakeHost,
    binding: Effect.Success<ReturnType<typeof makeBinding>>,
  ) => Effect.Effect<void, never, Scope.Scope>,
) {
  const ref = Host.define(owner.environmentId, {
    httpBaseUrl: "https://environment.example.test",
    defaultScopes: scopes,
    serverConfig: { featurePlugins: [plugin(initial, "generation-a")] },
  });
  return make({ name, hosts: [ref] })(
    Client.registerBearer(ref),
    Client.awaitConnected(ref),
    doStep(name, (state) =>
      makeBinding(state).pipe(Effect.flatMap((binding) => verify(state.host(ref), binding))),
    ),
  );
}

it.effect("dispatches an authorized project read with the selected release and generation", () =>
  nativeReadStory("authorized native read", [AuthOrchestrationReadScope], (host, harness) =>
    Effect.gen(function* () {
      host.setRpcHandler(WS_METHODS.pluginsInvoke, ({ socket, request }) =>
        Effect.sync(() => {
          const input = decodeRead(request.payload);
          socket.sendExitSuccess(request.id, { requestId: input.requestId, value: "paired-read" });
        }),
      );
      const binding = yield* harness.bind(initial);
      yield* harness.waitForGrant;
      yield* harness.waitForGeneration("generation-a");
      const socket = yield* host.awaitSocket();

      const result = yield* Effect.promise(() => binding.read(operation, {}));
      expect({ result, requests: socket.sentRequests(WS_METHODS.pluginsInvoke) }).toEqual({
        result: { ok: true, value: "paired-read" },
        requests: [
          expect.objectContaining({
            payload: expect.objectContaining({
              pluginId: initial.pluginId,
              releaseId: initial.releaseId,
              generation: "generation-a",
              operationId: operation.localId,
              scope: { ...owner, type: "project" },
            }),
          }),
        ],
      });
    }),
  ),
);

it.effect("refuses an ungranted project read before dispatch", () =>
  nativeReadStory("denied native read", [], (host, harness) =>
    Effect.gen(function* () {
      const binding = yield* harness.bind(initial);
      expect((yield* harness.waitForGrant).authenticated).toBe(true);
      yield* harness.waitForGeneration("generation-a");
      const socket = yield* host.awaitSocket();

      expect(yield* Effect.promise(() => binding.read(operation, {}))).toEqual({
        ok: false,
        code: "forbidden",
        retryable: false,
      });
      expect(socket.sentRequests(WS_METHODS.pluginsInvoke)).toEqual([]);
    }),
  ),
);

it.effect(
  "interrupts replaced and disposed reads while admitting a new release on the same session",
  () =>
    nativeReadStory("native read lifetime", [AuthOrchestrationReadScope], (host, harness) =>
      Effect.gen(function* () {
        const held = yield* Queue.unbounded<Parameters<HostRpcHandler>[0]>();
        const awaitDispatch = (pending: Promise<unknown>) =>
          Queue.take(held).pipe(
            Effect.raceFirst(
              Effect.promise(() => pending).pipe(
                Effect.flatMap((result) =>
                  Effect.die(new Error(`Read settled before dispatch: ${JSON.stringify(result)}`)),
                ),
              ),
            ),
          );
        host.setRpcHandler(WS_METHODS.pluginsInvoke, (call) =>
          Effect.gen(function* () {
            const input = decodeRead(call.request.payload);
            if (input.generation === "generation-b") {
              call.socket.sendExitSuccess(call.request.id, {
                requestId: input.requestId,
                value: "replacement-reply",
              });
              return;
            }
            yield* Queue.offer(held, call);
            return yield* Effect.never;
          }),
        );

        const old = yield* harness.bind(initial);
        const next = yield* harness.bind(replacement);
        yield* harness.waitForGrant;
        yield* harness.waitForGeneration("generation-a");
        const session = harness.getSession();
        const socket = yield* host.awaitSocket();
        const replaceCatalog = (entry: ReturnType<typeof plugin>) =>
          Effect.gen(function* () {
            host.pushServerConfig({
              version: 1,
              type: "snapshot",
              config: { ...host.serverConfig, featurePlugins: [entry] },
            });
            yield* harness.waitForGeneration(entry.generation);
            expect(harness.getSession()).toBe(session);
            expect(harness.getInitialPlugins()).toEqual([plugin(initial, "generation-a")]);
          });

        expect(yield* Effect.promise(() => next.read(operation, {}))).toMatchObject({
          ok: false,
          code: "incompatible",
        });
        expect(socket.sentRequests(WS_METHODS.pluginsInvoke)).toEqual([]);

        const pending = old.read(operation, {});
        const first = yield* awaitDispatch(pending);
        expect(first.request.payload).toMatchObject({ generation: "generation-a" });

        yield* replaceCatalog(plugin(replacement, "generation-b"));
        expect(yield* Effect.promise(() => next.read(operation, {}))).toEqual({
          ok: true,
          value: "replacement-reply",
        });
        expect(socket.sentRequests(WS_METHODS.pluginsInvoke).at(-1)?.payload).toMatchObject({
          releaseId: replacement.releaseId,
          generation: "generation-b",
          scope: { ...owner, type: "project" },
        });
        expect(yield* Effect.promise(() => pending)).toMatchObject({
          ok: false,
          code: "cancelled",
        });
        yield* Deferred.await(first.interrupted);
        first.socket.sendExitSuccess(first.request.id, {
          requestId: decodeRead(first.request.payload).requestId,
          value: "late-from-replaced-release",
        });

        yield* replaceCatalog(plugin(replacement, "generation-c"));
        const pendingOnDispose = next.read(operation, {});
        const last = yield* awaitDispatch(pendingOnDispose);
        expect(last.request.payload).toMatchObject({ generation: "generation-c" });
        next.dispose();
        expect(yield* Effect.promise(() => pendingOnDispose)).toMatchObject({
          ok: false,
          code: "cancelled",
        });
        yield* Deferred.await(last.interrupted);
        last.socket.sendExitSuccess(last.request.id, {
          requestId: decodeRead(last.request.payload).requestId,
          value: "late-after-dispose",
        });
        expect(yield* Effect.promise(() => next.read(operation, {}))).toMatchObject({
          ok: false,
          code: "cancelled",
        });
        expect(
          socket
            .sentRequests(WS_METHODS.pluginsInvoke)
            .map((frame) => decodeRead(frame.payload).generation),
        ).toEqual(["generation-a", "generation-b", "generation-c"]);
      }),
    ),
);
