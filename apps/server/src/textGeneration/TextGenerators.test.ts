// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node can replay a request inside fetch
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "effect-rstest";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { TextGeneratorConfig } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, rs } from "@rstest/core";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (
  generator: Partial<TextGeneratorConfig>,
  policy?: ManagedPolicySummary,
  middleware: (client: HttpClient.HttpClient) => HttpClient.HttpClient = (client) => client,
) =>
  TextGenerators.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.updateService(HttpClient.HttpClient, middleware),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    limit: "max_completion_tokens",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ message: { content: '{"title":"Fix login"}' } }] },
    empty: { choices: [{ finish_reason: "stop", message: { content: "  " } }] },
    cutOff: { choices: [{ finish_reason: "length", message: { content: '{"title":' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    limit: "max_tokens",
    auth: ["x-api-key", "secret"],
    reply: { content: [{ type: "text", text: '{"title":"Fix login"}' }] },
    empty: { stop_reason: "end_turn", content: [] },
    cutOff: { stop_reason: "max_tokens", content: [{ type: "text", text: '{"title":' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = rs.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      expect(body[api.limit]).toBe(512);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!({ ...request, maxOutputTokens: 512 }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
    expect(failure.kind).toBeUndefined();

    const kindOf = (reply: unknown) => {
      upstream.mockResolvedValueOnce(Response.json(reply));
      return Effect.flip(
        run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).pipe(Effect.map((error) => error.kind));
    };
    expect(yield* kindOf(api.empty)).toBe("empty");
    expect(yield* kindOf({ unexpected: true })).toBe("invalid-output");
    expect(yield* kindOf(api.cutOff)).toBe("output-limit");
  }),
);

it.effect("refuses a stale feature task immediately before sending a model request", () =>
  Effect.gen(function* () {
    const upstream = rs.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const rejected = new TextGenerationError({ operation: "generateFeature", detail: "stale" });
    const run = yield* generators.featureRunner(ID);
    const failure = yield* run!({
      ...request,
      operation: "generateFeature",
      beforeDispatch: Effect.fail(rejected),
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(failure).toBe(rejected);
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("rejects a revoked named key after preflight and interrupts a pending feature", () =>
  Effect.gen(function* () {
    const revoked = yield* Deferred.make<void>();
    const generators = yield* TextGenerators.make.pipe(
      Effect.provideService(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: (_, options) =>
            Effect.sync(() => {
              options?.onGuard?.({
                isCurrent: () => !Deferred.isDoneUnsafe(revoked),
                revoked: Deferred.await(revoked),
              });
              return ["fixture"];
            }),
          invalidate: () => Deferred.succeed(revoked, undefined).pipe(Effect.asVoid),
          label: () => Effect.succeed("fixture"),
        }),
      ),
    );
    const run = (yield* generators.featureRunner(ID))!;
    const received = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();
    const upstream = rs.fn<typeof fetch>(async (_, init) => {
      await new Response(init?.body).text();
      received.resolve(init!.signal!);
      return response.promise;
    });
    const generate = (beforeDispatch: typeof run.checkConfig) =>
      run({
        ...request,
        operation: "generateFeature",
        beforeDispatch,
        isDispatchCurrent: run.isConfigCurrent!,
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const pending = yield* Effect.forkChild(generate(run.checkConfig));
    const signal = yield* Effect.promise(() => received.promise);
    yield* Deferred.succeed(revoked, undefined);
    expect(run.isConfigCurrent!()).toBe(false);
    yield* Effect.flip(Fiber.join(pending));
    expect(signal.aborted).toBe(true);
    response.resolve(Response.json({}));
    yield* Effect.flip(generate(Effect.void));
    expect(upstream).toHaveBeenCalledTimes(1);
    yield* Effect.flip(run.checkConfig);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          textGenerators: {
            [ID]: {
              kind: "anthropic",
              baseUrl: "https://fixture.invalid/v1",
              apiKey: { provider: SecretProviderId.make("fixture"), reference: "key" },
            },
          },
        }),
        FetchHttpClient.layer,
      ),
    ),
  ),
);

it.effect("checks a feature after HTTP middleware and immediately before fetch", () =>
  Effect.gen(function* () {
    let prepared = false;
    let current = false;
    let checked = false;
    const upstream = rs.fn<typeof fetch>(async (_url, init) => {
      expect(checked).toBe(true);
      expect(init?.body).toBeInstanceOf(ReadableStream);
      expect(await new Response(init?.body).json()).toMatchObject({ model: "some/model" });
      return Response.json({ content: [{ type: "text", text: '{"title":"ok"}' }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { kind: "anthropic", apiKey: "secret" },
          undefined,
          HttpClient.mapRequest((req) => {
            prepared = true;
            return req;
          }),
        ),
      ),
    );
    const run = yield* generators.featureRunner(ID);
    const generate = () =>
      run!({
        ...request,
        operation: "generateFeature",
        beforeDispatch: Effect.void,
        isDispatchCurrent: () => {
          checked = prepared;
          queueMicrotask(() => {
            checked = false;
          });
          return current;
        },
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* generate().pipe(Effect.flip);
    expect(upstream).not.toHaveBeenCalled();
    current = true;
    prepared = false;
    expect(yield* generate()).toEqual({ title: "ok" });
    expect(upstream).toHaveBeenCalledTimes(1);

    let released = false;
    upstream.mockImplementationOnce(async (_url, init) => {
      current = false;
      await new Response(init?.body).text();
      released = true;
      return Response.json({ content: [{ type: "text", text: '{"title":"ok"}' }] });
    });
    const result = yield* generate().pipe(Effect.result);
    expect(released).toBe(false);
    expect(Result.isFailure(result)).toBe(true);
    expect(upstream).toHaveBeenCalledTimes(2);
  }),
);

it.live("never replays a configured feature request on HTTP 421", () =>
  Effect.gen(function* () {
    let received = 0;
    const server = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeHttp.createServer((req, res) => {
          received++;
          req.resume();
          req.on("end", () => res.writeHead(421).end("{}"));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return server;
      }),
      (server) =>
        Effect.promise(async () => {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }),
    );
    const { port } = server.address() as NodeNet.AddressInfo;
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "secret" })),
    );
    const run = yield* generators.featureRunner(ID);
    const failure = yield* run!({ ...request, operation: "generateFeature" }).pipe(Effect.flip);
    expect(failure.detail).toContain("HTTP 421");
    expect(received).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("decodes a feature's whole JSON reply, never one element of an array", () =>
  Effect.gen(function* () {
    const scored = Schema.Struct({ label: Schema.String, score: Schema.Int });
    const array = [
      { label: "first", score: 87 },
      { label: "second", score: 12 },
    ];
    const plain = JSON.stringify(array);
    const upstream = rs.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const run = yield* generators.featureRunner(ID);
    const generate = (outputSchema: Schema.Codec<unknown, unknown>, content: string) => {
      upstream.mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
      return run!({ ...request, operation: "generateFeature", outputSchema }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.result,
      );
    };
    const replies = [plain, `Scores:\n\`\`\`json\n${plain}\n\`\`\``, `See [1].\n${plain}`];
    for (const reply of replies) {
      expect(yield* generate(Schema.Array(scored), reply)).toEqual(Result.succeed(array));
      const asObject = yield* generate(scored, reply);
      expect(Result.isFailure(asObject) && asObject.failure.kind).toBe("invalid-output");
    }
    expect(yield* generate(scored, 'Here [1] is {"label":"one","score":1}.')).toEqual(
      Result.succeed({ label: "one", score: 1 }),
    );
    expect(yield* generate(Schema.Array(Schema.Int), "[3, 4]")).toEqual(Result.succeed([3, 4]));
    expect(yield* generate(scored, '[answer: {"label":"one","score":1}]')).toEqual(
      Result.succeed({ label: "one", score: 1 }),
    );
    for (const text of ["Score [87] points", "Score [high] points"]) {
      expect(yield* generate(Schema.String, JSON.stringify(text))).toEqual(Result.succeed(text));
    }
    expect(upstream).toHaveBeenCalledTimes(replies.length * 2 + 5);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = rs.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = rs.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

it.effect("accepts null optional model names and content text", () =>
  Effect.gen(function* () {
    const upstream = rs.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/messages") {
        return Response.json({
          stop_reason: "end_turn",
          content: [
            { type: "thinking", text: null },
            { type: "text", text: '{"title":"Fix login"}' },
          ],
        });
      }
      return String(url).includes("anthropic.test")
        ? Response.json({ data: [{ id: "claude-sonnet", display_name: null }], has_more: false })
        : Response.json({ data: [{ id: "gpt-4o", name: null }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })),
    );
    const openAIModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("openai-draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://openai.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(openAIModels.models).toEqual([{ id: "gpt-4o", name: "gpt-4o" }]);

    const anthropicModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("anthropic-draft"),
        config: {
          kind: "anthropic",
          baseUrl: "https://anthropic.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(anthropicModels.models).toEqual([{ id: "claude-sonnet", name: "claude-sonnet" }]);

    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
  }),
);

it.effect.each([
  {
    name: "skips gemini and minimax substrings",
    models: ["gemini-2.5-pro", "minimax-m2.5", "gpt-4o-mini"],
    expected: "gpt-4o-mini",
  },
  {
    name: "skips words that only contain a small token",
    models: ["minicpm-v2", "nanobots", "flashlight", "haikus", "gemini-2.5-flash"],
    expected: "gemini-2.5-flash",
  },
  {
    name: "falls back to the first model",
    models: ["gemini-2.5-pro", "minimax-m2.5"],
    expected: "gemini-2.5-pro",
  },
])("picks the right automatic test model: $name", ({ models, expected }) =>
  Effect.gen(function* () {
    let sentModel: string | undefined;
    const upstream = rs.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/chat/completions")) {
        sentModel = JSON.parse(String(init?.body)).model;
        return Response.json({
          model: sentModel,
          choices: [{ finish_reason: "stop", message: { content: "OK" } }],
        });
      }
      return Response.json({ data: models.map((id) => ({ id })) });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const tested = yield* generators
      .listModels({ id: ID, test: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe(expected);
    expect(sentModel).toBe(expected);
  }),
);
