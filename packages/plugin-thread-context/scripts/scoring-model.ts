// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { GeneratedScore, scoringModelSelection } from "../src/scoringMetadata.ts";

const ModelRequest = Schema.Struct({
  model: Schema.Literal(scoringModelSelection.model),
  max_completion_tokens: Schema.Literal(512),
  messages: Schema.Tuple([Schema.Struct({ role: Schema.Literal("user"), content: Schema.String })]),
});
type ModelRequest = typeof ModelRequest.Type;
const encodeReply = Schema.encodeEffect(Schema.fromJsonString(GeneratedScore));

export const scoringFixtureReply = {
  score: 87,
  summary: "The result is clear and complete.",
} as const;

export const acquireScoringModel = Effect.fn("ScoringModel.acquire")(function* (
  port = 3106,
  onRequest?: (request: ModelRequest) => Effect.Effect<void>,
) {
  const requests: ModelRequest[] = [];
  const context = yield* Layer.build(
    NodeHttpServer.layer(NodeHttp.createServer, { port, host: "127.0.0.1" }),
  );
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.method === "GET" && request.url === "/v1/models") {
          return yield* HttpServerResponse.json({
            data: [{ id: scoringModelSelection.model, name: "Result scoring fixture" }],
          });
        }
        if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
          return HttpServerResponse.empty({ status: 404 });
        }
        const body = yield* HttpServerRequest.schemaBodyJson(ModelRequest, {
          onExcessProperty: "error",
        });
        requests.push(body);
        if (onRequest !== undefined) yield* onRequest(body);
        const content = yield* encodeReply(scoringFixtureReply);
        return yield* HttpServerResponse.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content },
            },
          ],
        });
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
    );
    const { address } = yield* HttpServer.HttpServer;
    const boundPort = address._tag === "UnixPathAddress" ? 0 : address.port;
    return {
      baseUrl: `http://127.0.0.1:${boundPort}/v1`,
      requests: () => requests.slice(),
    };
  }).pipe(Effect.provide(context));
});

/** Promise adapter for the packaged proof; the model server belongs to this scope. */
export async function serveScoringModel(port = 3106) {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const model = await Effect.runPromise(
      acquireScoringModel(port).pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
    );
    return { ...model, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}
