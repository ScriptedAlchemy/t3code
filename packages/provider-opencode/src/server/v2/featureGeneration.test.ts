// oxlint-disable-next-line effecttsgo/node-builtin-import -- only a real socket shows Node resending a request
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "@rstest/core";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { generateFeature } from "./featureGeneration.ts";
import { readFeatureRoutes } from "./featureRoute.ts";

const SECRET = "synthetic-key";
const PACKAGE = "@opencode/ai/providers/openai-compatible";
const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const reply = (options: { model?: string; finish?: string; delta?: object } = {}) =>
  `data: ${JSON.stringify({
    id: "1",
    object: "chat.completion.chunk",
    model: options.model ?? "wire-model",
    choices: [
      {
        index: 0,
        delta: options.delta ?? { role: "assistant", content: '{"answer":"ok"}' },
        finish_reason: options.finish ?? "stop",
      },
    ],
    usage,
  })}\n\ndata: [DONE]\n\n`;
const toolCall = {
  role: "assistant",
  tool_calls: [
    { index: 0, id: "c", type: "function", function: { name: "read", arguments: "{}" } },
  ],
};

const startGateway = (respond: (response: NodeHttp.ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const received: Array<{ headers: NodeHttp.IncomingHttpHeaders; body: string }> = [];
      const server = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          received.push({ headers: request.headers, body });
          respond(response);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as NodeNet.AddressInfo;
      return { server, received, baseURL: `http://127.0.0.1:${port}/v1` };
    }),
    ({ server }) =>
      Effect.promise(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }),
  );

const generate = (
  baseURL: string,
  beforeDispatch: Effect.Effect<void, TextGenerationError>,
  approved = "route",
  isDispatchCurrent = () => true,
) =>
  generateFeature(
    {
      providerID: "gateway",
      wireModel: "wire-model",
      baseURL,
      reasoningField: "reasoning_content",
      apiKey: Redacted.make(SECRET),
      identity: Redacted.make("route"),
    },
    {
      cwd: "/unused",
      route: Redacted.make(approved),
      modelSelection: {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "gateway/configured",
      },
      prompt: "Synthetic prompt.",
      outputSchema: Schema.Struct({ answer: Schema.String }),
      beforeDispatch,
      isDispatchCurrent,
    },
  );

const sse = { "content-type": "text/event-stream" };

it.live.each<{
  readonly name: string;
  readonly respond: (response: NodeHttp.ServerResponse) => void;
  readonly fails?: string;
  readonly billed?: boolean;
}>([
  {
    name: "a plain answer",
    respond: (response) => response.writeHead(200, sse).end(reply()),
    billed: true,
  },
  ...[421, 429, 503].map((status) => ({
    name: `HTTP ${status}`,
    respond: (response: NodeHttp.ServerResponse) =>
      response.writeHead(status, { "retry-after": "0" }).end(`{"error":{"message":"${SECRET}"}}`),
    fails: `HTTP ${status}`,
  })),
  {
    name: "a redirect",
    respond: (response) => response.writeHead(307, { location: "/v1/chat/completions" }).end(),
    fails: "did not complete",
  },
  {
    name: "a dropped connection",
    respond: (response) => response.destroy(),
    fails: "did not complete",
  },
  {
    name: "another model",
    respond: (response) => response.writeHead(200, sse).end(reply({ model: "cheaper" })),
    fails: "did not confirm the selected model",
    billed: true,
  },
  {
    name: "a tool call",
    respond: (response) =>
      response.writeHead(200, sse).end(reply({ delta: toolCall, finish: "tool_calls" })),
    fails: "plain answer",
    billed: true,
  },
  {
    name: "a cut-off answer",
    respond: (response) => response.writeHead(200, sse).end(reply({ finish: "length" })),
    fails: "output limit",
    billed: true,
  },
])("sends once and settles $name", ({ respond, fails, billed }) =>
  Effect.gen(function* () {
    const { baseURL, received } = yield* startGateway(respond);
    const reported: Array<unknown> = [];
    let sentBeforeCheck = -1;
    const result = yield* generate(
      baseURL,
      Effect.sync(() => {
        sentBeforeCheck = received.length;
      }),
    ).pipe(
      Effect.provideService(ReportUsage, (value) => Effect.sync(() => reported.push(value))),
      Effect.match({
        onFailure: (error) => ({ failed: `${error.message} ${JSON.stringify(error)}` }),
        onSuccess: (answer) => ({ answer }),
      }),
    );

    expect(sentBeforeCheck).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(received[0]!.headers.traceparent).toBeUndefined();
    const body = JSON.parse(received[0]!.body);
    expect(body).toMatchObject({
      model: "wire-model",
      messages: [{ role: "user", content: "Synthetic prompt." }],
    });
    expect(body).not.toHaveProperty("tools");
    if (fails === undefined) expect(result).toEqual({ answer: { answer: "ok" } });
    else {
      expect(result).toEqual({ failed: expect.stringContaining(fails) });
      expect(result).not.toEqual({ failed: expect.stringContaining(SECRET) });
    }
    expect(reported).toEqual(
      billed
        ? [expect.objectContaining({ usageStatus: "complete", inputTokens: 7, outputTokens: 3 })]
        : [],
    );
  }).pipe(Effect.scoped),
);

it.live("rejects a changed account before reserving or sending a request", () =>
  Effect.gen(function* () {
    const { baseURL, received } = yield* startGateway((response) => response.end());
    let reserved = false;
    const error = yield* generate(
      baseURL,
      Effect.sync(() => {
        reserved = true;
      }),
      "previous-account",
    ).pipe(Effect.asVoid, Effect.flip);
    expect(error.message).toContain("route changed");
    expect(reserved).toBe(false);
    expect(received).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.live("rejects withdrawal during asynchronous SDK request preparation", () =>
  Effect.gen(function* () {
    const { baseURL, received } = yield* startGateway((response) => response.end());
    let current = true;
    const checks: boolean[] = [];
    yield* generate(
      baseURL,
      Effect.sync(() => {
        queueMicrotask(() => {
          current = false;
        });
      }),
      "route",
      () => {
        checks.push(current);
        return current;
      },
    ).pipe(Effect.asVoid, Effect.flip);
    expect(checks).toEqual([false]);
    expect(received).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.live("withholds the prompt when the route changes after fetch starts", () =>
  Effect.gen(function* () {
    const { baseURL, received } = yield* startGateway((response) =>
      response.writeHead(200, sse).end(reply()),
    );
    let current = true;
    const result = yield* generate(baseURL, Effect.void, "route", () => {
      queueMicrotask(() => {
        current = false;
      });
      return current;
    }).pipe(Effect.option);
    expect(current).toBe(false);
    expect(received).toHaveLength(0);
    expect(result._tag).toBe("None");
  }).pipe(Effect.scoped),
);

it.live("sends nothing when the host's last check fails", () =>
  Effect.gen(function* () {
    const { baseURL, received } = yield* startGateway((response) => response.end());
    const stale = new TextGenerationError({ operation: "generateFeature", detail: "stale" });
    expect(yield* generate(baseURL, Effect.fail(stale)).pipe(Effect.asVoid, Effect.flip)).toBe(
      stale,
    );
    expect(received).toHaveLength(0);
  }).pipe(Effect.scoped),
);

const baseURL = "https://gateway.invalid/v1";
const configured = {
  package: PACKAGE,
  env: ["GATEWAY_KEY"],
  settings: { baseURL },
  models: { configured: {} },
};
const catalog = {
  provider: { id: "gateway", package: PACKAGE, settings: { baseURL } } as object,
  model: {
    id: "configured",
    modelID: "wire-model",
    providerID: "gateway",
    enabled: true,
    package: PACKAGE,
    settings: { baseURL },
    compatibility: { reasoningField: "reasoning_content" },
  } as object,
  connections: [{ type: "env", name: "GATEWAY_KEY" }] as ReadonlyArray<object>,
  configured: configured as object,
  hostEnvironment: {} as NodeJS.ProcessEnv,
  environment: { GATEWAY_KEY: SECRET, OPENCODE_DB: ":memory:" } as NodeJS.ProcessEnv,
};
const readRoute = (changed: Partial<typeof catalog> = {}, coldReads = 0) => {
  const state = { ...catalog, ...changed };
  let providerReads = 0;
  const responses: Record<string, unknown> = {
    "/api/model": { data: [state.model] },
    "/api/provider": { data: [state.provider] },
    "/api/integration/gateway": { data: { connections: state.connections } },
    "/api/config": [
      { type: "document", info: { providers: { gateway: state.configured } } },
      { type: "directory", path: "/config" },
    ],
  };
  return readFeatureRoutes("/project", { environment: state.environment, external: false }).pipe(
    Effect.provideService(HostProcess.Environment, state.hostEnvironment),
    Effect.provide(NodeServices.layer),
    Effect.map((routes) => routes.get("gateway/configured")),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              request.url.endsWith("/api/provider") && providerReads++ < coldReads
                ? { data: [{ id: "opencode", package: "built-in" }] }
                : responses[new URL(request.url).pathname],
            ),
          ),
        ),
      ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://opencode.invalid"))),
    ),
  );
};

it.effect("binds the endpoint, key, wire model and reasoning field to the route", () =>
  Effect.gen(function* () {
    const route = yield* readRoute();
    expect(route).toMatchObject({
      wireModel: "wire-model",
      baseURL,
      reasoningField: "reasoning_content",
    });
    expect(String(route!.identity)).not.toContain(SECRET);
    const other = "https://other.invalid/v1";
    const identities = yield* Effect.forEach(
      [
        {},
        { environment: { GATEWAY_KEY: "replacement" } },
        { model: { ...catalog.model, modelID: "renamed" } },
        { model: { ...catalog.model, compatibility: { reasoningField: "reasoning" } } },
        {
          provider: { ...catalog.provider, settings: { baseURL: other } },
          model: { ...catalog.model, settings: { baseURL: other } },
          configured: { ...configured, settings: { baseURL: other } },
        },
      ],
      (change) => Effect.map(readRoute(change), (changed) => Redacted.value(changed!.identity)),
    );
    expect(identities[0]).toBe(Redacted.value(route!.identity));
    expect(new Set(identities).size).toBe(identities.length);
  }),
);

it.effect("waits for a cold server to list the configured provider", () =>
  Effect.gen(function* () {
    const reading = yield* readRoute({}, 3).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(reading)).toMatchObject({ wireModel: "wire-model" });
  }),
);

const env = catalog.connections[0]!;
it.effect("pins the active saved account even when two accounts use the same key", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${home}/opencode`);
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(`${home}/opencode/opencode.db`)),
      (db) => Effect.sync(() => db.close()),
    );
    db.exec(
      "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer)",
    );
    const insert = db.prepare("INSERT INTO credential VALUES (?, 'gateway', ?, ?)");
    const saved = JSON.stringify({ type: "key", key: "saved-key" });
    insert.run("first", saved, 1);
    insert.run("next", saved, 0);
    const route = (id: string) =>
      readRoute({
        environment: { XDG_DATA_HOME: home, GATEWAY_KEY: SECRET },
        connections: [{ type: "credential", method: "key", id }, env],
      });
    const first = yield* route("first");
    expect(Redacted.value(first!.apiKey)).toBe("saved-key");
    db.exec("UPDATE credential SET active = 1 - active");
    expect(yield* route("first")).toBeUndefined();
    const next = yield* route("next");
    expect(Redacted.value(next!.identity)).not.toBe(Redacted.value(first!.identity));
    db.prepare("UPDATE credential SET value = ? WHERE id = 'next'").run(
      JSON.stringify({ type: "key", key: "replacement" }),
    );
    const rotated = yield* route("next");
    expect(Redacted.value(rotated!.identity)).not.toBe(Redacted.value(next!.identity));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each<{ readonly name: string } & Partial<typeof catalog>>([
  {
    name: "an unavailable saved credential ahead of the env key",
    connections: [{ type: "credential", id: "cred_1", label: "Saved", method: "key" }, env],
  },
  {
    name: "an inline key omitted from the listing",
    configured: { ...configured, settings: { baseURL, apiKey: "override" } },
  },
  { name: "a separate integration", provider: { ...catalog.provider, integrationID: "other" } },
  { name: "no active connection", connections: [] },
  { name: "a connection that needs sign-in", connections: [{ ...env, status: {} }] },
  { name: "an unset key", environment: {} },
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"].map((name) => ({
    name: `an OpenCode-only certificate setting in ${name}`,
    environment: { ...catalog.environment, [name]: "/opencode/custom" },
  })),
  {
    name: "a host proxy cleared only for OpenCode",
    hostEnvironment: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://proxy.invalid" },
    environment: { ...catalog.environment, HTTP_PROXY: "" },
  },
  ...["HTTPS_PROXY", "http_proxy", "ALL_PROXY"].map((name) => ({
    name: `a required proxy in ${name}`,
    environment: { ...catalog.environment, [name]: "https://proxy.invalid" },
  })),
  {
    name: "a company identity",
    provider: { ...catalog.provider, experimental: { identity: "corp" } },
  },
  {
    name: "a configured identity the server omits",
    configured: { ...configured, identity: "corp" },
  },
  {
    name: "provider TLS settings",
    provider: { ...catalog.provider, settings: { baseURL, tls: { cert: "c", key: "k" } } },
  },
  { name: "an inline key", model: { ...catalog.model, settings: { baseURL, apiKey: "inline" } } },
  { name: "custom headers", model: { ...catalog.model, headers: { "x-org": "1" } } },
  { name: "a custom body", model: { ...catalog.model, body: { user: "1" } } },
  {
    name: "unsupported compatibility",
    model: { ...catalog.model, compatibility: { maxTokensField: "max_tokens" } },
  },
  {
    name: "another package",
    model: { ...catalog.model, package: "@opencode/ai/providers/openai" },
  },
  { name: "a disabled model", model: { ...catalog.model, enabled: false } },
  { name: "a model the user never configured", configured: { ...configured, models: {} } },
  { name: "an endpoint the user never configured", configured: { ...configured, settings: {} } },
  { name: "an env key the user never configured", configured: { ...configured, env: [] } },
])("offers no route for $name", (change) =>
  Effect.gen(function* () {
    expect(yield* readRoute(change)).toBeUndefined();
  }),
);
