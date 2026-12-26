import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  PluginPreviewSessionInput,
} from "@t3tools/contracts/pluginPreview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";

const decodeSessionInput = Schema.decodeUnknownEffect(PluginPreviewSessionInput);

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const previews = yield* FeaturePreviews.FeaturePreviews;
    const sessions = yield* SessionStore.SessionStore;
    yield* router.add(
      "GET",
      `${PLUGIN_PREVIEW_MEDIA_PATH}/frame`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const principal = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
        const url = requestUrl(request);
        if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
        const input = yield* decodeSessionInput(Object.fromEntries(url.value.searchParams)).pipe(
          Effect.result,
        );
        if (input._tag === "Failure") return HttpServerResponse.empty({ status: 400 });
        return yield* Effect.raceFirst(
          previews.frame(input.success, principal).pipe(
            Effect.map((frame) =>
              HttpServerResponse.uint8Array(frame.bytes, {
                headers: {
                  "content-type": frame.contentType,
                  "cache-control": "no-store, no-transform",
                  "x-content-type-options": "nosniff",
                  "content-security-policy": "default-src 'none'; sandbox",
                  [PLUGIN_PREVIEW_OBSERVATION_HEADER]: encodeURIComponent(
                    JSON.stringify(frame.observation),
                  ),
                },
              }),
            ),
            Effect.catchTags({
              PluginPreviewError: (error) =>
                Effect.succeed(
                  HttpServerResponse.empty({
                    status:
                      error.code === "forbidden"
                        ? 403
                        : error.code === "ended" || error.code === "unavailable"
                          ? 410
                          : error.code === "invalid-scope"
                            ? 404
                            : 503,
                  }),
                ),
            }),
          ),
          sessions.awaitInvalidation(principal.sessionId).pipe(
            Effect.as(HttpServerResponse.empty({ status: 401 })),
            Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 401 })),
          ),
        );
      }),
    );
  }),
);
