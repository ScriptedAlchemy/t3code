import * as ClientServices from "@t3tools/client-runtime/client-feature-services";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import * as Rpc from "@t3tools/client-runtime/rpc";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import * as FeatureOperations from "@t3tools/client-runtime/rpc/feature-operations";
import * as FeatureCommands from "@t3tools/client-runtime/rpc/feature-commands";
import * as FeatureSubscriptions from "@t3tools/client-runtime/rpc/feature-subscriptions";
import * as Runtime from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCodeQueryResult } from "@t3tools/contracts/projectCode";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { defineFeatureCommand } from "@t3tools/plugin-api/feature-domain";
import type { FeatureReadScope } from "@t3tools/plugin-api/feature-client";
import { defineFeatureService } from "@t3tools/plugin-api/feature-services";
import { defineFeatureSubscription } from "@t3tools/plugin-api/feature-subscription";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource } from "gt-react";
import * as Schema from "effect/Schema";
import { describe, expect, it, rs } from "@rstest/core";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { createHostFeatureClient, createWebServiceClient } from "./featureClient";
import { createFeatureClientLifetime } from "./featureClientLifetime";
import { createWebServiceContainer } from "./webServices";

const provideAtomRuntime = Runtime.provideAtomRuntime;

function useFakeConnection() {
  const registry = {
    run: <A, E>(environmentId: EnvironmentId, request: Effect.Effect<A, E>) => {
      expect(environmentId).toBe(projectScope.environmentId);
      return request;
    },
  } as unknown as (typeof EnvironmentRegistry.EnvironmentRegistry)["Service"];
  const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry));
  return rs
    .spyOn(Runtime, "provideAtomRuntime")
    .mockImplementation((atoms, _runtime) =>
      provideAtomRuntime(atoms, runtime as unknown as typeof _runtime),
    );
}

const identity = { pluginId: "test/context", releaseId: "v1", hostApiVersion: "1" };
const projectScope = {
  type: "project",
  environmentId: "environment-a",
  projectId: "project-a",
} as const;
const threadScope = {
  environmentId: projectScope.environmentId,
  projectId: projectScope.projectId,
  threadId: "thread-a",
};
const operation = defineFeatureOperation({
  localId: "query",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});
const checkoutOperation = { ...operation, requiresCheckout: true } as const;
const record = defineFeatureCommand({
  localId: "record",
  version: "1",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});
const projectOperation = defineFeatureOperation({
  ...operation,
  localId: "project-query",
  scope: "project",
});
const progress = defineFeatureSubscription({
  localId: "progress",
  version: "1",
  domainId: "notes",
  state: Schema.Int,
});
const success = { ok: true, value: "reply" } as const;
const stubRpc = () =>
  rs.spyOn(FeatureOperations, "invokeFeatureOperation").mockReturnValue(Effect.succeed(success));
const cancelled = { ok: false, code: "cancelled", retryable: false } as const;
const unavailable = { available: false, code: "unavailable" } as const;
const forbidden = { available: false, code: "forbidden" } as const;
const invalidScope = { available: false, code: "invalid-scope" } as const;

function config(generation = "generation-a"): Pick<ServerConfig, "environment" | "featurePlugins"> {
  return {
    environment: {
      environmentId: EnvironmentId.make(projectScope.environmentId),
      label: "Environment A",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, connectionProbe: true },
    },
    featurePlugins: [
      {
        ...identity,
        available: true,
        generation,
        domains: [
          {
            localId: "notes",
            stateVersion: 1,
            commands: [{ localId: record.localId, version: record.version }],
          },
        ],
        subscriptions: [{ localId: "progress", version: "1", domainId: "notes" }],
        operations: [operation, projectOperation].map(({ localId, version, scope, access }) => ({
          localId,
          version,
          scope,
          access,
        })),
      },
    ],
  };
}

function fakeSession(id: string): RpcSession {
  return { id } as unknown as RpcSession;
}

async function startPendingInvoke(
  client: ReturnType<typeof createHostFeatureClient>,
  invokeRpc: ReturnType<typeof stubRpc>,
) {
  const started = Promise.withResolvers<AbortSignal>();
  invokeRpc.mockImplementationOnce(() =>
    Effect.callback((_resume, signal) => {
      started.resolve(signal);
    }),
  );
  const result = client.invoke(identity, operation, "input", { scope: threadScope });
  const rpcSignal = await Promise.race([
    started.promise,
    result.then((settled) => {
      throw new Error(`Invocation settled before reaching the RPC: ${JSON.stringify(settled)}`);
    }),
  ]);
  return { result, rpcSignal };
}

function createBinding(session: RpcSession, isCurrent?: () => boolean, generation?: string) {
  const lifetime = createFeatureClientLifetime(isCurrent);
  return {
    client: createHostFeatureClient(threadScope, session, config(generation), true, true, lifetime),
    revokeIfStale: () => {
      if (!lifetime.isActive()) lifetime.dispose();
    },
  };
}

describe("host feature client", () => {
  it("requires an owned thread and operate permission before any command or receipt lookup", async () => {
    using dispatch = rs.spyOn(FeatureCommands, "executeFeatureCommand");
    const session = fakeSession("first");
    const client = createHostFeatureClient(
      threadScope,
      session,
      config(),
      true,
      true,
      createFeatureClientLifetime(),
    );
    const options = { scope: threadScope, commandId: "command:record" };
    expect(client.commandAvailability(identity, "notes", record, threadScope)).toEqual(forbidden);
    await expect(client.command(identity, "notes", record, "data", options)).resolves.toMatchObject(
      { ok: false, code: "forbidden", uncertain: false },
    );
    const project = createHostFeatureClient(
      projectScope,
      session,
      config(),
      true,
      true,
      createFeatureClientLifetime(),
      true,
    );
    await expect(
      project.command(identity, "notes", record, "data", options),
    ).resolves.toMatchObject({ ok: false, code: "invalid-scope", uncertain: false });
    for (const scope of [projectScope, { ...projectScope, threadId: threadScope.threadId }]) {
      await expect(
        client.command(identity, "notes", record, "data", {
          ...options,
          scope: scope as typeof threadScope,
        }),
      ).resolves.toMatchObject({ ok: false, code: "invalid-scope", uncertain: false });
    }
    // A command without a thread needs only the containing project, and the same permission.
    const saveNote = { ...record, scope: "project" as const };
    expect(client.commandAvailability(identity, "notes", saveNote, projectScope)).toEqual(
      forbidden,
    );
    expect(project.commandAvailability(identity, "notes", saveNote, projectScope)).toMatchObject({
      available: true,
    });
    expect(project.commandAvailability(identity, "notes", saveNote, threadScope)).toMatchObject({
      code: "invalid-scope",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("pins command dispatch and marks an interrupted mutation uncertain without resending", async () => {
    using _connection = useFakeConnection();
    const started = Promise.withResolvers<void>();
    using dispatch = rs.spyOn(FeatureCommands, "executeFeatureCommand").mockReturnValue(
      Effect.callback(() => {
        started.resolve();
      }),
    );
    const session = fakeSession("first");
    const lifetime = createFeatureClientLifetime();
    const client = createHostFeatureClient(
      threadScope,
      session,
      config(),
      true,
      true,
      lifetime,
      true,
    );
    const options = { scope: threadScope, commandId: "command:record", expectedRevision: 2 };
    const result = client.command(identity, "notes", record, "data", options);
    await started.promise;
    lifetime.dispose();
    await expect(result).resolves.toMatchObject({
      ok: false,
      code: "cancelled",
      uncertain: true,
      commandId: options.commandId,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[4]).toMatchObject({
      ...options,
      expectedGeneration: "generation-a",
      expectedSession: session,
    });
  });

  it("cancels an in-flight RPC and stops advertising operations on disconnect", async () => {
    using _connection = useFakeConnection();
    using invokeRpc = stubRpc();
    const session = fakeSession("first");
    let currentSession: RpcSession | null = session;
    const binding = createBinding(session, () => currentSession === session);
    const { result, rpcSignal } = await startPendingInvoke(binding.client, invokeRpc);
    currentSession = null;
    const staleAvailability = binding.client.availability(identity, operation, threadScope);
    binding.revokeIfStale();

    expect(staleAvailability).toEqual(unavailable);
    expect(binding.client.availability(identity, operation, threadScope)).toEqual(unavailable);
    await expect(result).resolves.toEqual(cancelled);
    expect(rpcSignal.aborted).toBe(true);
  });

  it("forwards a watch's resume cursor and ends it with the client lifetime", async () => {
    using _connection = useFakeConnection();
    const started = Promise.withResolvers<void>();
    using watchRpc = rs.spyOn(FeatureSubscriptions, "watchFeatureSubscription").mockReturnValue(
      Effect.callback(() => {
        started.resolve();
      }),
    );
    const session = fakeSession("first");
    let currentSession: RpcSession | null = session;
    const binding = createBinding(session, () => currentSession === session);
    expect(binding.client.subscriptionAvailability(identity, progress, threadScope)).toEqual({
      available: true,
      generation: "generation-a",
      stateVersion: 1,
    });
    expect(
      binding.client.subscriptionAvailability(identity, progress, projectScope as never),
    ).toEqual(invalidScope);
    const onUpdate = rs.fn();
    const result = binding.client.watch(identity, progress, {
      scope: threadScope,
      cursor: "cursor:last-applied",
      onUpdate,
    });
    await started.promise;
    expect(watchRpc.mock.calls[0]?.[2]).toMatchObject({
      scope: threadScope,
      cursor: "cursor:last-applied",
      onUpdate,
    });
    currentSession = null;
    binding.revokeIfStale();
    await expect(result).resolves.toEqual(cancelled);
    expect(binding.client.subscriptionAvailability(identity, progress, threadScope)).toEqual(
      unavailable,
    );
  });

  it("does not advertise operations when there is no connected session", () => {
    const client = createHostFeatureClient(
      threadScope,
      null,
      config(),
      true,
      true,
      createFeatureClientLifetime(),
    );
    expect(client.availability(identity, operation, threadScope)).toEqual(unavailable);
  });

  it("uses the new session and plugin generation on reconnect without reviving the old client", async () => {
    using _connection = useFakeConnection();
    using invokeRpc = stubRpc();
    const firstSession = fakeSession("first");
    const secondSession = fakeSession("second");
    let currentSession: RpcSession | null = firstSession;
    const first = createBinding(firstSession, () => currentSession === firstSession);
    const { result } = await startPendingInvoke(first.client, invokeRpc);
    currentSession = null;
    first.revokeIfStale();
    await expect(result).resolves.toEqual(cancelled);

    currentSession = secondSession;
    const second = createBinding(
      secondSession,
      () => currentSession === secondSession,
      "generation-b",
    );
    const options = { scope: threadScope };
    await expect(second.client.invoke(identity, operation, "input", options)).resolves.toEqual(
      success,
    );
    expect(first.client.availability(identity, operation, threadScope)).toEqual(unavailable);
    await expect(first.client.invoke(identity, operation, "input", options)).resolves.toEqual(
      cancelled,
    );

    expect(invokeRpc).toHaveBeenCalledTimes(2);
    const firstOptions = invokeRpc.mock.calls[0]![3];
    const secondOptions = invokeRpc.mock.calls[1]![3];
    expect(firstOptions.expectedSession).toBe(firstSession);
    expect(firstOptions.expectedGeneration).toBe("generation-a");
    expect(secondOptions.expectedSession).toBe(secondSession);
    expect(secondOptions.expectedGeneration).toBe("generation-b");
  });

  it("lets project pages and thread panels read their own project without a thread", async () => {
    using _connection = useFakeConnection();
    using invokeRpc = stubRpc();
    const owners = [
      threadScope,
      { environmentId: projectScope.environmentId, projectId: projectScope.projectId },
      {
        environmentId: projectScope.environmentId,
        projectId: projectScope.projectId,
        threadId: null,
      },
    ];
    const rejected = [
      { ...projectScope, environmentId: "environment-b" },
      { ...projectScope, projectId: "project-b" },
      { ...projectScope, threadId: "thread-a" },
      { environmentId: projectScope.environmentId, projectId: projectScope.projectId },
      { ...threadScope, threadId: null },
      threadScope,
    ];
    for (const owner of owners) {
      const client = createHostFeatureClient(
        owner,
        fakeSession("first"),
        config(),
        true,
        true,
        createFeatureClientLifetime(),
      );
      expect(client.availability(identity, projectOperation, projectScope)).toMatchObject({
        available: true,
      });
      // A project scope never satisfies a thread-scoped operation.
      expect(client.availability(identity, operation, projectScope)).toEqual(invalidScope);
      for (const scope of rejected) {
        expect(client.availability(identity, projectOperation, scope as FeatureReadScope)).toEqual(
          invalidScope,
        );
      }
      await expect(
        client.invoke(identity, projectOperation, "input", { scope: projectScope }),
      ).resolves.toEqual(success);
    }
    expect(invokeRpc).toHaveBeenCalledTimes(owners.length);
    for (const call of invokeRpc.mock.calls) expect(call[3].scope).toEqual(projectScope);
  });

  it("rejects a different or missing thread on a thread-scoped owner", () => {
    const { client } = createBinding(fakeSession("first"));
    expect(client.availability(identity, operation, threadScope)).toMatchObject({
      available: true,
    });
    expect(
      client.availability(identity, operation, { ...threadScope, threadId: "thread-b" }),
    ).toEqual(invalidScope);
    expect(client.availability(identity, operation, projectScope)).toEqual(invalidScope);
  });

  it("forbids availability and invocation without the operation read grant", async () => {
    using invokeRpc = stubRpc();
    const client = createHostFeatureClient(
      threadScope,
      fakeSession("first"),
      config(),
      false,
      true,
      createFeatureClientLifetime(),
    );
    expect(client.availability(identity, operation, threadScope)).toEqual(forbidden);
    expect(client.availability(identity, projectOperation, projectScope)).toEqual(forbidden);
    await expect(
      client.invoke(identity, operation, "input", { scope: threadScope }),
    ).resolves.toEqual({ ok: false, code: "forbidden", retryable: false });
    expect(invokeRpc).not.toHaveBeenCalled();
  });

  it("forbids checkout operations without file read access but leaves ordinary operations available", async () => {
    using invokeRpc = stubRpc();
    const client = createHostFeatureClient(
      threadScope,
      fakeSession("first"),
      config(),
      true,
      false,
      createFeatureClientLifetime(),
    );
    expect(client.availability(identity, checkoutOperation, threadScope)).toEqual(forbidden);
    expect(client.availability(identity, operation, threadScope)).toMatchObject({
      available: true,
    });
    await expect(
      client.invoke(identity, checkoutOperation, "input", { scope: threadScope }),
    ).resolves.toEqual({ ok: false, code: "forbidden", retryable: false });
    expect(invokeRpc).not.toHaveBeenCalled();
  });

  it("cancels an in-flight invoke on permission downgrade and forbids the replacement client", async () => {
    using _connection = useFakeConnection();
    using invokeRpc = stubRpc();
    const session = fakeSession("first");
    let canRead = true;
    const binding = createBinding(session, () => canRead);
    const { result, rpcSignal } = await startPendingInvoke(binding.client, invokeRpc);
    canRead = false;
    binding.revokeIfStale();
    const downgraded = createHostFeatureClient(
      threadScope,
      session,
      config(),
      false,
      true,
      createFeatureClientLifetime(),
    );

    await expect(result).resolves.toEqual(cancelled);
    expect(rpcSignal.aborted).toBe(true);
    expect(binding.client.availability(identity, operation, threadScope)).toEqual(unavailable);
    expect(downgraded.availability(identity, operation, threadScope)).toEqual(forbidden);
    await expect(
      downgraded.invoke(identity, operation, "input", { scope: threadScope }),
    ).resolves.toEqual({ ok: false, code: "forbidden", retryable: false });
    expect(invokeRpc).toHaveBeenCalledTimes(1);
  });

  it("cancels an already-aborted caller signal without dispatching an RPC", async () => {
    using invokeRpc = stubRpc();
    const { client } = createBinding(fakeSession("first"));
    const result = client.invoke(identity, operation, "input", {
      scope: threadScope,
      signal: AbortSignal.abort(),
    });
    await expect(result).resolves.toEqual(cancelled);
    expect(invokeRpc).not.toHaveBeenCalled();
    expect(client.availability(identity, operation, threadScope)).toMatchObject({
      available: true,
    });
  });

  it("binds symbol search to the draft or saved checkout and reports missing plugins", async () => {
    const environmentId = EnvironmentId.make(projectScope.environmentId);
    const draftConfig = {
      ...config(),
      environment: {
        ...config().environment,
        capabilities: { projectCode: true },
      },
    } as Pick<ServerConfig, "environment" | "featurePlugins">;
    const readAtom = appAtomRegistry.get.bind(appAtomRegistry);
    using _config = rs
      .spyOn(appAtomRegistry, "get")
      .mockImplementation((atom) =>
        atom === serverEnvironment.configValueAtom(environmentId) ? draftConfig : readAtom(atom),
      );
    using _provide = rs
      .spyOn(Runtime, "provideAtomRuntime")
      .mockReturnValue(<A, E, R>(effect: Effect.Effect<A, E, R>) => effect as never);
    using _run = rs
      .spyOn(Runtime, "runEnvironmentCommand")
      .mockImplementation(((_environmentId: EnvironmentId, effect: never) => effect) as never);
    const answer = (index: Partial<ProjectCodeQueryResult["index"]>, names: string[] = []) =>
      ({
        coverage: { state: names.length === 0 ? "unavailable" : "complete" },
        index: { indexedCommit: null, ...index },
        matches: names.map((name) => ({
          symbol: { name, kind: "function", path: "src/a.ts", startLine: 3 },
        })),
      }) as unknown as ProjectCodeQueryResult;
    const interrupted = Promise.withResolvers<void>();
    const inFlight = Promise.withResolvers<void>();
    using query = rs
      .spyOn(Rpc, "requestInSession")
      .mockReturnValueOnce(
        Effect.fail({
          _tag: "analysis-failed",
          path: "/a",
          reason: "worker-failed",
          plugin: { id: "", failure: "not-installed" },
        }) as never,
      )
      .mockReturnValueOnce(Effect.succeed(answer({ state: "partial" }, ["needle"])) as never)
      .mockReturnValueOnce(
        Effect.callback<never>(() => {
          inFlight.resolve();
          return Effect.sync(() => interrupted.resolve());
        }) as never,
      );
    const session = fakeSession("first");
    const lifetime = createFeatureClientLifetime();
    const draft = createHostFeatureClient(
      { environmentId: projectScope.environmentId, projectId: projectScope.projectId },
      session,
      draftConfig,
      false,
      true,
      lifetime,
      false,
      mSource,
    );
    const mixed = {
      ...draftConfig,
      featurePlugins:
        draftConfig.featurePlugins?.flatMap((entry) => [
          entry,
          { ...entry, pluginId: "example/scoped", projectFolder: true as const },
        ]) ?? [],
    };
    const composer = (pluginId: string) =>
      createHostFeatureClient(
        projectScope,
        session,
        mixed,
        true,
        true,
        lifetime,
        false,
        ((message: string) => message) as M,
        pluginId,
      );
    expect(composer(identity.pluginId).projectSymbolSearch).toBeDefined();
    expect(composer("example/scoped").projectSymbolSearch).toBeUndefined();
    const scoped = createHostFeatureClient(
      { environmentId: projectScope.environmentId, projectId: projectScope.projectId },
      session,
      {
        ...draftConfig,
        featurePlugins:
          draftConfig.featurePlugins?.map((entry) => ({ ...entry, projectFolder: true })) ?? [],
      },
      true,
      true,
      lifetime,
      false,
      ((message: string) => message) as M,
    );
    expect(scoped.projectSymbolSearch).toBeUndefined();
    const search = () =>
      draft.projectSymbolSearch?.search(" needle ", new AbortController().signal);
    await expect(search()).resolves.toEqual({
      symbols: [],
      indexNotice: expect.stringContaining("Choose one in Settings → Plugins"),
    });
    await expect(search()).resolves.toEqual({
      symbols: [{ name: "needle", kind: "function", path: "src/a.ts", startLine: 3 }],
    });
    for (const [boundSession, method, input] of query.mock.calls) {
      expect(boundSession).toBe(session);
      expect(method).toBe(WS_METHODS.projectCodeQuery);
      expect(input).toEqual({
        projectId: projectScope.projectId,
        query: { operation: "search", text: "needle", limit: 10 },
      });
    }

    const saved = createHostFeatureClient(
      threadScope,
      session,
      draftConfig,
      true,
      true,
      lifetime,
      false,
      mSource,
    );
    const abandoned = saved.projectSymbolSearch?.search("needle", new AbortController().signal);
    expect(abandoned).toBeDefined();
    await inFlight.promise;
    expect(query).toHaveBeenLastCalledWith(session, WS_METHODS.projectCodeQuery, {
      projectId: threadScope.projectId,
      threadId: threadScope.threadId,
      query: { operation: "search", text: "needle", limit: 10 },
    });
    lifetime.dispose();
    await interrupted.promise;
    await expect(abandoned).resolves.toBeNull();
  });
});

it("cancels a settled service reply when the client is disposed before its await resumes", async () => {
  using _invoke = rs.spyOn(ClientServices, "invokeClientService").mockResolvedValue(success);
  const lifetime = createFeatureClientLifetime();
  const service = createWebServiceClient(
    createWebServiceContainer([]),
    {
      environmentId: EnvironmentId.make(projectScope.environmentId),
      projectId: null,
      threadId: null,
      session: {} as RpcSession,
    },
    lifetime,
  );
  const definition = defineFeatureService({
    id: "test/echo",
    version: "1",
    scope: "environment",
    target: "web",
    input: Schema.String,
    output: Schema.String,
    error: Schema.Never,
  });
  const pending = service(identity.pluginId, "echo", definition, "probe");
  lifetime.dispose();
  lifetime.resume();
  expect(await pending).toEqual(cancelled);
  expect(await service(identity.pluginId, "echo", definition, "live")).toEqual(success);
});
