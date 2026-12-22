// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { GeneratedScore, scoringModelSelection } from "../src/scoringMetadata.ts";

/** The isolated policy sends only these fields: no tools, history, or workspace. */
const ModelRequest = Schema.Struct({
  model: Schema.Literal(scoringModelSelection.model),
  messages: Schema.Tuple([Schema.Struct({ role: Schema.Literal("user"), content: Schema.String })]),
  max_completion_tokens: Schema.optionalKey(Schema.Int),
});
export type ScoringModelRequest = typeof ModelRequest.Type;
const encodeReply = Schema.encodeEffect(Schema.fromJsonString(GeneratedScore));

export const scoringFixtureApiKey = "scoring-fixture-key";
export const scoringFixtureReply = {
  score: 87,
  summary: "The result is clear and complete.",
} as const;

/** A loopback OpenAI-compatible endpoint with a fixed reply. `onRequest` can hold a reply open. */
export const acquireScoringModel = Effect.fn("ScoringModel.acquire")(function* (
  port = 3106,
  onRequest?: (request: ScoringModelRequest) => Effect.Effect<void>,
) {
  const requests: ScoringModelRequest[] = [];
  const context = yield* Layer.build(
    NodeHttpServer.layer(NodeHttp.createServer, { port, host: "127.0.0.1" }),
  );
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.authorization !== `Bearer ${scoringFixtureApiKey}`)
          return HttpServerResponse.empty({ status: 401 });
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
          choices: [{ finish_reason: "stop", message: { content } }],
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
