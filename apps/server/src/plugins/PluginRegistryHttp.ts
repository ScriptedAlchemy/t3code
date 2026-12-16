import { desktopPluginProof } from "@t3tools/shared/desktopReadinessProof";
import { toFeatureUiRelease, type FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Mime from "effect/http/Mime";

import type { ArtifactStore } from "./ArtifactStore.ts";
import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import * as PluginRegistry from "./PluginRegistry.ts";

const prefix = "/api/plugin-registry";
const descriptorPath = `${prefix}/web.json` as const;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

function publicWebContribution(release: FeaturePluginRelease) {
  if (
    !release.artifacts.web ||
    (!release.contributions.length &&
      ![release.providedServices, release.requiredServices, release.optionalServices].some(
        (services) => services?.some(({ token }) => token.target === "web"),
      ))
  )
    return;
  const ui = toFeatureUiRelease(release);
  const workers = release.projectWorkers?.filter((worker) => worker.evidence?.version === "2");
  return {
    release: {
      ...ui,
      artifacts: {
        web: {
          ...ui.artifacts.web,
          entry: ui.artifacts.web.entry.replace(/^\/federation\//, prefix + "/"),
        },
      },
    },
    effectVersion: release.effectVersion,
    ...(workers?.length
      ? { evidence: { includeArchived: workers.some((worker) => worker.includeArchived === true) } }
      : {}),
  };
}

const respond = Effect.fn("PluginRegistryHttp.respond")(function* (
  pathname: string,
  contentType: string,
  body: Uint8Array,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const challenge = request.headers["x-t3-plugin-challenge"];
  const secret = (yield* ServerConfig.ServerConfig).desktopReadinessSecret;
  const proof =
    secret && challenge && /^[a-f0-9]{32}$/.test(challenge)
      ? yield* desktopPluginProof(secret, challenge, pathname, contentType, body)
      : undefined;
  return HttpServerResponse.uint8Array(body, {
    contentType,
    headers: proof ? { ...headers, "X-T3-Plugin-Proof": proof } : headers,
  });
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(PluginRegistry.PluginRegistry);
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const assets = new Map<string, ArtifactStore["Service"]>();
    const plugins = [];
    if (Option.isSome(registry)) {
      for (const { release, digest, store } of registry.value.installations.values()) {
        if (
          !runtime.catalog.some(
            (item) =>
              item.pluginId === release.pluginId &&
              item.releaseId === release.releaseId &&
              item.available,
          )
        )
          continue;
        const contribution = publicWebContribution(release);
        if (!contribution) continue;
        plugins.push(contribution);
        assets.set(digest, store);
      }
    }
    const descriptor = new TextEncoder().encode(
      yield* encodeJson({ format: 1, plugins }).pipe(Effect.orDie),
    );
    yield* router.add(
      "GET",
      descriptorPath,
      respond(descriptorPath, "application/json", descriptor),
    );
    yield* router.add(
      "GET",
      `${prefix}/installed/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = Option.getOrUndefined(requestUrl(request))?.pathname ?? "";
        const match = /^\/api\/plugin-registry\/installed\/([a-f0-9]{64})\/(web\/.+)$/.exec(path);
        const store = match && assets.get(match[1]!);
        if (!store) return HttpServerResponse.empty({ status: 404 });
        const content = yield* store.webAsset(match[1]!, match[2]!).pipe(Effect.option);
        if (Option.isNone(content)) return HttpServerResponse.empty({ status: 404 });
        return yield* respond(
          path,
          Option.getOrElse(Mime.getType(path), () => "application/octet-stream"),
          content.value,
        );
      }),
    );
  }),
);
