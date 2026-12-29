import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import * as CodexErrors from "effect-codex-app-server/errors";
import { expect, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CodexSessionPlugins from "./CodexSessionPlugins.ts";

type Input = typeof CodexSessionPlugins.codexSessionService.input.Type;
type Output = typeof CodexSessionPlugins.codexSessionService.output.Type;
const decodeInput = Schema.decodeUnknownSync(CodexSessionPlugins.codexSessionService.input);
type Runtime = Parameters<CodexSessionPlugins.SessionPlugins["bind"]>[0];

const client = {
  raw: {
    request: (method: string) =>
      method === "config/read"
        ? Effect.succeed({ config: {} })
        : Effect.fail(
            new CodexErrors.CodexAppServerTransportError({
              operation: "write-output-stream",
              cause: "fixture",
            }),
          ),
    notifications: Stream.empty,
    requests: Stream.empty,
    notify: () => Effect.void,
    respond: () => Effect.void,
    respondError: () => Effect.void,
  },
};
const outcome = (call: Effect.Effect<unknown, string>) =>
  call.pipe(Effect.match({ onFailure: (tag) => tag, onSuccess: () => "answered" }));
const turn = { operation: "turn", cwd: "/repo", disabledSkills: [], mcpServers: [] } as const;

const runtime = (
  plugins: Record<string, (input: Input) => Effect.Effect<Output, FeatureServiceError>>,
): Runtime => ({
  environmentServiceProviders: () =>
    Object.keys(plugins).map((pluginId) => ({ pluginId, localId: "session" })),
  // The service has one definition, so the generic call is only ever this one.
  invokeEnvironmentService: ((
    pluginId: string,
    _localId: string,
    _definition: unknown,
    input: unknown,
  ) =>
    Effect.suspend(() =>
      plugins[pluginId]!(decodeInput(input)),
    )) as Runtime["invokeEnvironmentService"],
});

it.effect("a turn waits for the plugins to start, and a provider probe does not", () =>
  Effect.gen(function* () {
    const plugins = yield* CodexSessionPlugins.make;
    const probe = { operation: "skills", cwd: "/repo", catalog: {} } as const;
    expect(yield* plugins.call(client, probe)).toEqual([]);
    const waiting = yield* Effect.forkChild(plugins.call(client, turn), { startImmediately: true });
    yield* plugins.bind(runtime({ "t3/example": () => Effect.succeed({ context: "Hello" }) }));
    expect(yield* Fiber.join(waiting)).toEqual([{ pluginId: "t3/example", context: "Hello" }]);

    const unbound = yield* CodexSessionPlugins.make;
    const late = yield* Effect.forkChild(unbound.call(client, turn), { startImmediately: true });
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(late)).toEqual([]);
  }),
);

it.effect("a plugin that fails or hangs does not hold up the turn or the other plugins", () =>
  Effect.gen(function* () {
    const plugins = yield* CodexSessionPlugins.make;
    yield* plugins.bind(
      runtime({
        "t3/fails": () => new FeatureServiceError({ reason: "internal" }),
        "t3/hangs": () => Effect.never,
        "t3/works": () => Effect.succeed({ context: "Hello" }),
      }),
    );
    const call = yield* Effect.forkChild(plugins.call(client, turn), { startImmediately: true });
    yield* TestClock.adjust("4 seconds");
    const replies = yield* Fiber.join(call);
    expect(replies).toEqual([{ pluginId: "t3/works", context: "Hello" }]);
    expect(CodexSessionPlugins.codexPluginContext(replies)).toEqual({ plugin_t3_works: "Hello" });
  }),
);

it.effect("a plugin reaches Codex only until its call ends", () =>
  Effect.gen(function* () {
    const plugins = yield* CodexSessionPlugins.make;
    const kept = yield* Deferred.make<Input["request"]>();
    yield* plugins.bind(
      runtime({
        "t3/example": ({ request }) =>
          Effect.gen(function* () {
            expect(yield* outcome(request("config/read", {}))).toBe("answered");
            expect(yield* outcome(request("other", {}))).toBe("CodexAppServerTransportError");
            yield* Deferred.succeed(kept, request);
            return {};
          }),
      }),
    );
    yield* plugins.call(client, { operation: "start", homePath: "/home" });
    const request = yield* Deferred.await(kept);
    expect(yield* outcome(request("config/read", {}))).toBe("CodexSessionCallEnded");
  }),
);
