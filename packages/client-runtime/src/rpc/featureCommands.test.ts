import { describe, expect, it } from "effect-rstest";
import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PluginCommandError,
  type PluginCommandInput,
  type PluginCommandResult,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureCommand } from "@t3tools/plugin-api/feature-domain";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type { RpcSession } from "./session.ts";
import { RpcPermissionGuard } from "./client.ts";
import { executeFeatureCommand, resolveFeatureCommand } from "./featureCommands.ts";
import {
  applyPluginScreenChange,
  type PluginScreenChange,
  type PluginScreenOutcome,
  pluginScreenRecordKey,
  settlePluginScreenNavigation,
  unansweredAtom,
} from "../pluginCatalog/screens.ts";

const identity = { pluginId: "test/context", releaseId: "v1", hostApiVersion: "1" };
const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
const command = defineFeatureCommand({
  localId: "context",
  version: "1",
  input: Schema.Struct({ limit: Schema.NumberFromString.check(Schema.isFinite()) }),
  output: Schema.Struct({ total: Schema.NumberFromString.check(Schema.isFinite()) }),
  error: Schema.Struct({ reason: Schema.Literal("missing-context") }),
});
const plugin: ServerFeaturePlugin = {
  ...identity,
  available: true,
  generation: "generation-a",
  operations: [],
  domains: [
    { localId: "counter", stateVersion: 1, commands: [{ localId: "context", version: "1" }] },
  ],
};
const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make(scope.environmentId),
    label: "Environment A",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  featurePlugins: [plugin],
};
const options = { scope, requestId: "request-a", commandId: CommandId.make("command-a") };

function session(
  handler: (input: PluginCommandInput) => Effect.Effect<PluginCommandResult, PluginCommandError>,
  initialConfig: Effect.Effect<ServerConfig> = Effect.succeed(config),
): RpcSession {
  return {
    client: { [WS_METHODS.pluginsCommand]: handler } as unknown as WsRpcProtocolClient,
    initialConfig,
    subscribeServerConfig: () =>
      Stream.fromEffect(initialConfig).pipe(
        Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
      ),
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("FeatureCommandsTest.makeHarness")(function* (initial: RpcSession) {
  const activeSession = yield* SubscriptionRef.make(Option.some(initial));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: config.environment.environmentId,
      label: "A",
      httpBaseUrl: "https://a.example.test",
      wsBaseUrl: "wss://a.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    setDiscoveredRoutes: () => Effect.void,
  });
  return { activeSession, supervisor };
});

describe("feature command client", () => {
  it.effect("never sends a mutation to a replacement generation on the same socket", () =>
    Effect.gen(function* () {
      const sent: Array<string | null> = [];
      const current = session((input) => {
        sent.push(input.generation);
        return Effect.succeed({
          requestId: input.requestId,
          commandId: input.commandId,
          revision: 2,
          replayed: true,
          value: { total: "7" },
        });
      });
      const { supervisor } = yield* makeHarness(current);
      const execute = (expectedGeneration: string | null) =>
        executeFeatureCommand(
          identity,
          "counter",
          command,
          { limit: 3 },
          { ...options, expectedGeneration },
        ).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
      expect(yield* execute("old-generation")).toMatchObject({
        ok: false,
        code: "incompatible",
        uncertain: false,
      });
      expect(sent).toEqual([]);
      expect(yield* execute(null)).toMatchObject({ ok: true, replayed: true });
      expect(sent).toEqual([null]);
    }),
  );
  it.effect("encodes the command once and returns the durable receipt identity and revision", () =>
    Effect.gen(function* () {
      const requests: PluginCommandInput[] = [];
      const current = session((request) => {
        requests.push(request);
        return Effect.succeed({
          requestId: request.requestId,
          commandId: request.commandId,
          value: { total: "7" },
          revision: 3,
          replayed: false,
        });
      });
      const { supervisor } = yield* makeHarness(current);
      const result = yield* executeFeatureCommand(
        identity,
        "counter",
        command,
        { limit: 3 },
        { ...options, expectedSession: current, expectedRevision: 2 },
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      );
      expect(result).toEqual({
        ok: true,
        commandId: "command-a",
        value: { total: 7 },
        revision: 3,
        replayed: false,
      });
      expect(requests).toEqual([
        {
          pluginId: "test/context",
          releaseId: "v1",
          generation: "generation-a",
          domainId: "counter",
          commandName: "context",
          commandVersion: "1",
          requestId: "request-a",
          commandId: "command-a",
          scope,
          input: { limit: "3" },
          deadlineMs: 10_000,
          expectedRevision: 2,
        },
      ]);
    }),
  );

  it.effect(
    "recovers the same command ID after a lost response even when the plugin is absent",
    () =>
      Effect.gen(function* () {
        const requests: PluginCommandInput[] = [];
        let activeConfig = config;
        const current = session(
          (request) => {
            requests.push(request);
            return requests.length === 1
              ? Effect.fail(
                  new PluginCommandError({
                    requestId: request.requestId,
                    commandId: request.commandId,
                    code: "deadline",
                    retryable: true,
                  }),
                )
              : Effect.succeed({
                  requestId: request.requestId,
                  commandId: request.commandId,
                  value: { total: "7" },
                  revision: 1,
                  replayed: true,
                });
          },
          Effect.sync(() => activeConfig),
        );
        const { supervisor } = yield* makeHarness(current);
        const execute = (requestId: string) =>
          executeFeatureCommand(
            identity,
            "counter",
            command,
            { limit: 3 },
            { ...options, requestId },
          ).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          );
        expect(yield* execute("first")).toEqual({
          ok: false,
          commandId: "command-a",
          code: "deadline",
          retryable: true,
          uncertain: true,
        });
        expect(requests).toHaveLength(1);
        activeConfig = { ...config, featurePlugins: [] };
        expect(yield* execute("retry")).toEqual({
          ok: true,
          commandId: "command-a",
          value: { total: 7 },
          revision: 1,
          replayed: true,
        });
        expect(requests).toMatchObject([
          { requestId: "first", commandId: "command-a", input: { limit: "3" } },
          { requestId: "retry", commandId: "command-a", generation: null, input: { limit: "3" } },
        ]);
      }),
  );

  it.effect(
    "rejects invalid scope, stale sessions, invalid input and unbounded deadlines before dispatch",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const current = session((request) => {
          calls++;
          return Effect.succeed({
            requestId: request.requestId,
            commandId: request.commandId,
            value: { total: "7" },
            revision: 1,
            replayed: false,
          });
        });
        const { supervisor } = yield* makeHarness(current);
        for (const [extra, input, code] of [
          [{ scope: { ...scope, environmentId: "environment-b" } }, { limit: 3 }, "invalid-scope"],
          [{ scope: { ...scope, projectId: "" } }, { limit: 3 }, "invalid-scope"],
          [{ expectedSession: session(() => Effect.never) }, { limit: 3 }, "unavailable"],
          [{}, { limit: "invalid" } as unknown as { limit: number }, "invalid-input"],
          [{ deadlineMs: 30_001 }, { limit: 3 }, "invalid-input"],
        ] as const) {
          expect(
            yield* executeFeatureCommand(identity, "counter", command, input, {
              ...options,
              ...extra,
            }).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
            ),
          ).toMatchObject({ ok: false, code, commandId: "command-a", uncertain: false });
        }
        expect(calls).toBe(0);
      }),
  );

  it.effect("never replays automatically after a connection is replaced", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const requests: PluginCommandInput[] = [];
      const replacementRequests: PluginCommandInput[] = [];
      const current = session((input) => {
        requests.push(input);
        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        );
      });
      const replacement = session((input) => {
        replacementRequests.push(input);
        return Effect.succeed({
          requestId: input.requestId,
          commandId: input.commandId,
          value: { total: "7" },
          revision: 1,
          replayed: false,
        });
      });
      const { activeSession, supervisor } = yield* makeHarness(current);
      const request = yield* executeFeatureCommand(
        identity,
        "counter",
        command,
        { limit: 3 },
        options,
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* SubscriptionRef.set(activeSession, Option.some(replacement));
      expect(yield* Fiber.join(request)).toEqual({
        ok: false,
        commandId: "command-a",
        code: "unavailable",
        retryable: true,
        uncertain: true,
      });
      yield* Deferred.await(released);
      expect(requests).toHaveLength(1);
      expect(replacementRequests).toEqual([]);
    }),
  );

  it.effect("marks timed out in-flight commands uncertain without changing their IDs", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const current = session(() =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const { supervisor } = yield* makeHarness(current);
      const request = yield* executeFeatureCommand(
        identity,
        "counter",
        command,
        { limit: 3 },
        { ...options, deadlineMs: 100 },
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(request)).toEqual({
        ok: false,
        commandId: "command-a",
        code: "deadline",
        retryable: true,
        uncertain: true,
      });
    }),
  );

  it.effect("checks correlation and output codecs and preserves declared refusals", () =>
    Effect.gen(function* () {
      for (const [response, expected] of [
        [
          Effect.succeed({
            requestId: "another-request",
            commandId: options.commandId,
            value: { total: "7" },
            revision: 1,
            replayed: false,
          }),
          { code: "internal", uncertain: true },
        ],
        [
          Effect.succeed({
            requestId: options.requestId,
            commandId: CommandId.make("another-command"),
            value: { total: "7" },
            revision: 1,
            replayed: false,
          }),
          { code: "internal", uncertain: true },
        ],
        [
          Effect.succeed({
            requestId: options.requestId,
            commandId: options.commandId,
            value: { total: "invalid" },
            revision: 1,
            replayed: false,
          }),
          { code: "internal", uncertain: true },
        ],
        [
          Effect.fail(
            new PluginCommandError({
              requestId: options.requestId,
              commandId: options.commandId,
              code: "refused",
              retryable: false,
              pluginError: { reason: "missing-context" },
            }),
          ),
          { code: "refused", uncertain: false, pluginError: { reason: "missing-context" } },
        ],
        [
          Effect.fail(
            new PluginCommandError({
              requestId: options.requestId,
              commandId: options.commandId,
              code: "forbidden",
              retryable: false,
            }),
          ),
          { code: "forbidden", uncertain: false },
        ],
      ] as const) {
        const { supervisor } = yield* makeHarness(session(() => response));
        expect(
          yield* executeFeatureCommand(identity, "counter", command, { limit: 3 }, options).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          ),
        ).toMatchObject({ ok: false, commandId: "command-a", ...expected });
      }
    }),
  );

  it("advertises only matching commands on the current environment", () => {
    const mixed = { ...scope, type: "project" };
    expect(resolveFeatureCommand(config, identity, "counter", command, mixed)).toEqual({
      available: false,
      code: "invalid-scope",
    });
    expect(resolveFeatureCommand(config, identity, "counter", command, scope)).toEqual({
      available: true,
      generation: "generation-a",
    });
    expect(
      resolveFeatureCommand(config, identity, "counter", { ...command, version: "2" }, scope),
    ).toEqual({ available: false, code: "incompatible" });
    expect(
      resolveFeatureCommand({ ...config, featurePlugins: [] }, identity, "counter", command, scope),
    ).toEqual({ available: false, code: "unavailable" });
    expect(
      resolveFeatureCommand(config, identity, "counter", command, {
        ...scope,
        environmentId: "environment-b",
      }),
    ).toEqual({ available: false, code: "invalid-scope" });
  });
});

describe("a change made from a plugin's screen", () => {
  const confirm = { title: "Delete it?", button: "Delete" };
  const record = (id: string) =>
    pluginScreenRecordKey(
      EnvironmentId.make(scope.environmentId),
      {
        localId: "note",
        scope: "environment",
        source: { ...identity, generation: "generation-a", operationVersion: "1" },
      },
      null,
      { id },
    );
  const change: PluginScreenChange = {
    recordKey: record("one"),
    title: "Delete",
    screen: {
      localId: "note",
      source: { ...identity, generation: "generation-a", operationVersion: "1" },
    },
    command: { domainId: "notes", localId: "delete", version: "1", scope: "environment", confirm },
    projectId: null,
    parameters: { id: "one" },
  };
  const served: ServerConfig = {
    ...config,
    featurePlugins: [
      {
        ...plugin,
        domains: [
          {
            localId: "notes",
            stateVersion: 1,
            commands: [{ localId: "delete", version: "1", scope: "environment", confirm }],
          },
        ],
      },
    ],
  };
  type Answer = Effect.Effect<Partial<PluginCommandResult>, Partial<PluginCommandError>>;
  /** Sends changes one after another. Each entry of `answers` replies to one request. */
  const screen = Effect.fn("FeatureCommandsTest.screen")(function* (...answers: Answer[]) {
    const sent: PluginCommandInput[] = [];
    let current = served;
    const { supervisor } = yield* makeHarness(
      session(
        (request) => {
          sent.push(request);
          const { requestId, commandId } = request;
          return answers.shift()!.pipe(
            Effect.map((answer) => ({
              requestId,
              commandId,
              revision: 0,
              replayed: false,
              value: {},
              ...answer,
            })),
            Effect.mapError(
              (error) =>
                new PluginCommandError({
                  requestId,
                  commandId,
                  code: "internal",
                  retryable: false,
                  ...error,
                }),
            ),
          );
        },
        Effect.sync(() => current),
      ),
    );
    let next = 0;
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const press = Effect.fnUntraced(function* (pressed = change) {
      const outcome: PluginScreenOutcome = yield* applyPluginScreenChange(
        pressed,
        registry,
        () => `id-${++next}`,
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      );
      return outcome;
    });
    return {
      sent,
      press,
      retry: (key: string) => registry.get(unansweredAtom(key)),
      serve: (config: ServerConfig) => void (current = config),
    };
  });

  it.effect("keeps the original retry after saving a different record on the same screen", () =>
    Effect.gen(function* () {
      const { sent, press, retry } = yield* screen(
        Effect.fail({ code: "deadline", retryable: true }),
        Effect.succeed({}),
        Effect.succeed({ replayed: true }),
      );
      yield* press();
      const other = { ...change, recordKey: record("two"), parameters: { id: "two" } };
      expect(retry(other.recordKey)).toBeNull();
      yield* press(other);
      yield* press(retry(record("one"))!.change);
      expect(sent[2]!.commandId).toBe(sent[0]!.commandId);
      expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
      expect(retry(change.recordKey)).toBeNull();
    }),
  );

  it("only suppresses refresh errors when the changed record actually navigates back", () => {
    let backs = 0;
    const complete = (key: string | null, focused = true, canGoBack = true) =>
      settlePluginScreenNavigation(change, { status: "done", close: true, message: "Saved" }, key, {
        isFocused: () => focused,
        canGoBack: () => canGoBack,
        goBack: () => {
          backs++;
        },
      });
    expect(complete(record("two"))).toBeNull();
    expect(complete(null)).toBeNull();
    expect(complete(change.recordKey, false)).toEqual({ status: "done", message: "Saved" });
    expect(complete(change.recordKey, true, false)).toEqual({ status: "done", message: "Saved" });
    expect(backs).toBe(0);
    expect(complete(change.recordKey)).toMatchObject({ close: true });
    expect(backs).toBe(1);
  });

  it.effect("keeps its ID until the plugin answers, and takes a new one afterwards", () =>
    Effect.gen(function* () {
      const { sent, press, serve } = yield* screen(
        Effect.fail({ code: "deadline", retryable: true }),
        Effect.fail({ code: "invalid-scope" }),
        Effect.succeed({ replayed: true, value: { message: "Deleted.", close: true } }),
        Effect.succeed({}),
      );
      expect(yield* press()).toMatchObject({ status: "failed", unanswered: { change } });
      // A plugin that stopped meanwhile says nothing about the first attempt.
      serve({ ...served, featurePlugins: [] });
      // Nor does the app's language, which changes only what the plugin calls it.
      const translated = { ...change, title: "Löschen" };
      expect(yield* press(translated)).toMatchObject({ unanswered: { change: translated } });
      serve(served);
      expect(yield* press()).toEqual({ status: "done", message: "Deleted.", close: true });
      expect(yield* press()).toEqual({ status: "done" });
      const [first, second, third, fourth] = sent.map(({ commandId }) => commandId);
      expect([second, third]).toEqual([first, first]);
      expect(fourth).not.toBe(first);
      expect(sent[0]).toMatchObject({
        scope: { type: "environment", environmentId: scope.environmentId },
        confirmed: true,
      });
      // The server refuses a retry whose input differs at all.
      for (const { input } of sent)
        expect(input).toEqual({ screenId: "note", parameters: { id: "one" } });
    }),
  );

  it.effect("treats another change as a new one, and shows the plugin's own refusal", () =>
    Effect.gen(function* () {
      const { sent, press } = yield* screen(
        Effect.fail({ code: "unavailable", retryable: true }),
        Effect.fail({ code: "refused", pluginError: { message: "It is already gone." } }),
        Effect.fail({ code: "forbidden" }),
      );
      yield* press();
      const other = { ...change, parameters: { id: "two" } };
      expect(yield* press(other)).toEqual({ status: "failed", message: "It is already gone." });
      expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
      expect(yield* press(other)).toMatchObject({
        status: "failed",
        message: "This connection can't make changes with this plugin.",
      });
    }),
  );
});
