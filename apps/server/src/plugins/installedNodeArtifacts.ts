// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { SecretProviderPluginRelease } from "@t3tools/plugin-api/secret-provider-release";
import {
  WEB_INSTALLED_PREFIX,
  type LocalRelease,
  type LocalSelection,
} from "@t3tools/plugin-api/installation";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";

import { ProviderPluginError } from "./ProviderPluginError.ts";

export const serveInstalledNode = Effect.fn("InstalledNodeArtifacts.serve")(function* <
  Release extends LocalRelease | FeaturePluginRelease | SecretProviderPluginRelease,
>({
  nodeFiles,
  selection,
}: {
  readonly selection: LocalSelection<Release>;
  readonly nodeFiles: ReadonlyMap<string, Uint8Array>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const prefix = `/${Hex.encode(yield* random.randomBytes(16))}`;
  const server = yield* NodeHttpServer.make(
    () => NodeHttp.createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }),
    { host: "127.0.0.1", port: 0 },
  ).pipe(Effect.mapError((cause) => new ProviderPluginError({ stage: "load", cause })));
  if (server.address._tag === "UnixPathAddress") {
    return yield* new ProviderPluginError({
      stage: "load",
      cause: "Expected a loopback TCP address.",
    });
  }
  const host = `127.0.0.1:${server.address.port}`;
  yield* server
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          (request.method !== "GET" && request.method !== "HEAD") ||
          request.headers.host !== host ||
          !request.url.startsWith(`${prefix}/`)
        ) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const path = request.url.slice(prefix.length);
        const bytes = nodeFiles.get(path);
        if (!bytes) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.uint8Array(bytes, {
          contentType: Option.getOrElse(Mime.getType(path), () => "application/octet-stream"),
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }),
    )
    .pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true));
  const plugins = selection.plugins.map((plugin) => {
    const { release } = plugin;
    const { node } = release.artifacts;
    const web = "web" in release.artifacts ? release.artifacts.web : undefined;
    if (!plugin.enabled) return plugin;
    const path =
      web === undefined
        ? node.entry
        : web.entry.startsWith(WEB_INSTALLED_PREFIX)
          ? web.entry.slice(0, WEB_INSTALLED_PREFIX.length + 64) + "/" + node.entry
          : undefined;
    if (path === undefined || !nodeFiles.has(path)) return plugin;
    const entry = `http://${host}${prefix}${path}`;
    return {
      ...plugin,
      release: { ...release, artifacts: { ...release.artifacts, node: { ...node, entry } } },
    };
  });
  return { ...selection, plugins };
});
