import { assert, expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  SecretRequestError,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly withConsumed?: SecretRequests.SecretRequests["Service"]["withConsumed"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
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
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)({
      withConsumed:
        overrides.withConsumed ??
        ((inputs, sink) =>
          Effect.forEach(inputs, (input) =>
            overrides.consumeSecret === undefined
              ? Effect.die("This test did not configure a secret source.")
              : overrides.consumeSecret(input),
          ).pipe(
            Effect.flatMap((values) =>
              sink(
                values,
                Effect.void,
                inputs.map((input) => input.destination),
              ),
            ),
          )),
    }),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = layerEnvironment({
      getThreadShell: () =>
        Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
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
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("t3_environment_read tells agents how loaded the machine is", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      machine: {
        pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
        cpuCount: 16,
        cpuUsedPercent: 93,
        memoryAvailableGb: 3.3,
        memoryTotalGb: 64,
        diskFreeGb: 812,
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it("keeps agent feedback out of the preferences agents read and write", () => {
  expect(
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      agentFeedback: { mode: "auto" },
    }),
  ).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input.caller, {
                  threadId,
                  providerSessionId: "provider:preferences",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                });
                assert.equal(input.ref, ref);
                return "lin-secret";
              }),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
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
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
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
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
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

it.effect("a secretRef approved for one server cannot be written to another", () =>
  Effect.gen(function* () {
    const updates = yield* Ref.make(0);
    const dependencies = layerEnvironment({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      // The approval names a different server than the one this call updates.
      withConsumed: (inputs, sink) =>
        sink(
          ["synthetic-approved-secret"],
          Effect.void,
          inputs.map(() => ({
            kind: "mcp-server" as const,
            projectId: null,
            name: McpServerName.make("another-server"),
            target: "https://another.example.test/mcp",
          })),
        ),
      updateSettings: () =>
        Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_mcp_server_update", {
          name: "vault-test",
          server: {
            url: "https://synthetic.example.test/mcp",
            headers: { Authorization: { secretRef: SecretRef.make("secret-ref:redirect") } },
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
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
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      withConsumed: (inputs, sink) =>
        Effect.acquireUseRelease(
          Ref.set(open, true),
          () =>
            Effect.gen(function* () {
              expect(inputs.map((input) => input.ref)).toEqual([first, second, first]);
              for (const input of inputs) {
                expect(input.projectId).toBe(liveThreadShell(threadId).projectId);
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
