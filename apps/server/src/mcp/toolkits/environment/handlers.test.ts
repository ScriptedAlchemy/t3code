import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "effect-rstest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly withConsumed?: SecretRequests.SecretRequests["Service"]["withConsumed"];
    readonly getThreadShell?: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
    readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSeed = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSupport =
    overrides.updateSettings === undefined
      ? layerSeed
      : Layer.effect(
          Settings.ServerSettingsService,
          Effect.map(Settings.ServerSettingsService, (real) => ({
            ...real,
            updateSettings: overrides.updateSettings!,
          })),
        ).pipe(Layer.provideMerge(layerSeed));
  const layerThreads =
    overrides.getThreadShell === undefined
      ? layerSupport
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) => ({
            ...real,
            getThreadShell: overrides.getThreadShell!,
          })),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSecrets =
    overrides.consumeSecret === undefined && overrides.withConsumed === undefined
      ? layerThreads
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret ?? real.consume,
              withConsumed:
                overrides.withConsumed ??
                (overrides.consumeSecret === undefined
                  ? real.withConsumed
                  : (inputs, sink) =>
                      Effect.forEach(inputs, overrides.consumeSecret!).pipe(
                        Effect.flatMap((values) =>
                          sink(
                            values,
                            Effect.void,
                            inputs.map((input) => input.destination),
                          ),
                        ),
                      )),
            }),
          ),
        ).pipe(Layer.provideMerge(layerThreads));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect("a pending vault read leaves the real thread lock available to Stop", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const readStarted = yield* Deferred.make<void>();
    const releaseRead = yield* Deferred.make<void>();
    const updates = yield* Ref.make(0);
    const dependencies = layerEnvironment({
      getThreadShell: () => Ref.get(caller),
      withConsumed: (inputs, sink) =>
        Effect.gen(function* () {
          expect(inputs).toHaveLength(1);
          yield* Deferred.succeed(readStarted, undefined);
          yield* Deferred.await(releaseRead);
          return yield* sink(
            ["synthetic-delayed-secret"],
            Effect.void,
            inputs.map((input) => input.destination),
          );
        }),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "vault-test",
          server: {
            command: "synthetic-mcp",
            env: { TOKEN: { secretRef: SecretRef.make("secret-ref:delayed") } },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(readStarted);
      // The production Stop command needs this same lock before publishing its invalidation.
      yield* executor.withLock(
        threadId,
        Ref.update(caller, (shell) => ({ ...shell, activeRunId: null })),
      );
      yield* Deferred.succeed(releaseRead, undefined);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect("rechecks approval after acquiring the final write lock", () =>
  Effect.gen(function* () {
    const approved = yield* Ref.make(true);
    const readFinished = yield* Deferred.make<void>();
    const updates = yield* Ref.make(0);
    const checks = yield* Ref.make(0);
    const validate = Ref.update(checks, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(approved)),
      Effect.flatMap((live) =>
        live ? Effect.void : Effect.fail(new SecretRequestError({ reason: "ref_unavailable" })),
      ),
    );
    const dependencies = layerEnvironment({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      withConsumed: (inputs, sink) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(readFinished, undefined);
          return yield* sink(
            ["synthetic-approved-secret"],
            validate,
            inputs.map((input) => input.destination),
          );
        }),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "vault-test",
          server: {
            url: "https://synthetic.example.test/mcp",
            headers: { Authorization: { secretRef: SecretRef.make("secret-ref:revoked") } },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(readFinished);
      yield* Ref.set(approved, false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(checks)).toBe(1);
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect("a secretRef cannot be redirected to another server name or endpoint", () =>
  Effect.gen(function* () {
    const updates = yield* Ref.make(0);
    const dependencies = layerEnvironment({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      withConsumed: (inputs, sink) =>
        sink(
          ["synthetic-approved-secret"],
          Effect.void,
          inputs.map(() => ({
            kind: "mcp-server" as const,
            projectId: null,
            name: McpServerName.make("vault-test"),
            target: "https://another.example.test/mcp",
          })),
        ),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      for (const [name, url] of [
        ["vault-test", "https://synthetic.example.test/mcp"],
        ["another-server", "https://another.example.test/mcp"],
      ] as const) {
        const result = yield* toolkit
          .handle("t3_mcp_server_update", {
            name,
            server: {
              url,
              headers: { Authorization: { secretRef: SecretRef.make("secret-ref:redirect") } },
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      }
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);

it.effect("keeps every referenced approval open through the single settings write", () =>
  Effect.gen(function* () {
    const first = SecretRef.make("secret-ref:first");
    const second = SecretRef.make("secret-ref:second");
    const open = yield* Ref.make(false);
    const checks = yield* Ref.make(0);
    const patches = yield* Ref.make<ReadonlyArray<ServerSettingsPatch>>([]);
    const validate = Ref.update(checks, (count) => count + 1);
    const dependencies = layerEnvironment({
      getThreadShell: () => Effect.succeed({ ...liveThreadShell(threadId), projectId }),
      withConsumed: (inputs, sink) =>
        Effect.acquireUseRelease(
          Ref.set(open, true),
          () =>
            Effect.gen(function* () {
              expect(inputs.map((input) => input.ref)).toEqual([first, second, first]);
              for (const input of inputs) {
                expect(input.projectId).toBe(projectId);
                expect(input.caller).toEqual({
                  threadId,
                  providerSessionId: "provider:preferences",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                });
              }
              return yield* sink(
                ["synthetic-one", "synthetic-two", "synthetic-one"],
                validate,
                inputs.map((input) => input.destination),
              );
            }),
          () => Ref.set(open, false),
        ),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          expect(yield* Ref.get(open)).toBe(true);
          expect(yield* Ref.get(checks)).toBe(1);
          yield* Ref.update(patches, (existing) => [...existing, patch]);
          return {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: { "vault-test": patch.mcpServers!["vault-test"]! },
          };
        }),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "vault-test",
          server: {
            command: "synthetic-mcp",
            env: {
              FIRST: { secretRef: first },
              SECOND: { secretRef: second },
              REPEATED: { secretRef: first, prefix: "prefix:" },
            },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(yield* Ref.get(open)).toBe(false);
      const saved = yield* Ref.get(patches);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.mcpServers?.["vault-test"]?.transport).toEqual({
        type: "stdio",
        command: "synthetic-mcp",
        args: [],
        env: [
          { name: "FIRST", value: "synthetic-one", sensitive: true },
          { name: "SECOND", value: "synthetic-two", sensitive: true },
          { name: "REPEATED", value: "prefix:synthetic-one", sensitive: true },
        ],
      });
      expect(result.at(-1)?.result).toEqual({
        servers: {
          "vault-test": {
            enabled: true,
            command: "synthetic-mcp",
            args: [],
            env: {
              FIRST: { stored: true },
              SECOND: { stored: true },
              REPEATED: { stored: true },
            },
          },
        },
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }),
);
