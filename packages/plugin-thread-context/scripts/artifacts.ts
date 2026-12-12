// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const acquireArtifacts = Effect.fn("ThreadContextArtifacts.acquire")(function* (
  port: number,
  relativeDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL(relativeDirectory, import.meta.url));
  const root = yield* fs.realPath(directory);
  yield* fs.access(path.join(root, "mf-manifest.json"));
  const withinRoot = (file: string) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const context = yield* Layer.build(
    NodeHttpServer.layer(NodeHttp.createServer, { port, host: "127.0.0.1" }),
  );
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.method !== "GET" && request.method !== "HEAD") {
          return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
        }
        const decoded = Option.liftThrowable(decodeURIComponent)(
          request.url.split("?", 1)[0] ?? "/",
        );
        if (
          Option.isNone(decoded) ||
          !decoded.value.startsWith("/") ||
          decoded.value.includes("\0")
        ) {
          return HttpServerResponse.empty({ status: 400 });
        }
        const requested = path.resolve(root, `.${decoded.value}`);
        if (!withinRoot(requested)) return HttpServerResponse.empty({ status: 404 });
        const real = yield* fs.realPath(requested).pipe(Effect.option);
        if (Option.isNone(real) || !withinRoot(real.value))
          return HttpServerResponse.empty({ status: 404 });
        const info = yield* fs.stat(real.value).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "File")
          return HttpServerResponse.empty({ status: 404 });
        const contentType = real.value.endsWith(".json") ? "application/json" : "text/javascript";
        const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
        return request.method === "HEAD"
          ? HttpServerResponse.empty({
              headers: {
                ...headers,
                "content-type": contentType,
                "content-length": String(info.value.size),
              },
            })
          : HttpServerResponse.uint8Array(yield* fs.readFile(real.value), { contentType, headers });
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 404 }))),
    );
    const { address } = yield* HttpServer.HttpServer;
    const boundPort = address._tag === "UnixPathAddress" ? 0 : address.port;
    return { entry: `http://127.0.0.1:${boundPort}/mf-manifest.json` };
  }).pipe(Effect.provide(context));
});

export const acquireThreadContextArtifacts = (port = 3103) =>
  acquireArtifacts(port, "../dist/federation/node");

export const acquireTransactionArtifacts = (port = 3104) =>
  acquireArtifacts(port, "../dist/federation/transaction-node");

export const acquireProjectWorkerArtifacts = (port = 3116) =>
  acquireArtifacts(port, "../dist/federation/project-worker-node");

export const acquireScoringArtifacts = (port = 3105) =>
  acquireArtifacts(port, "../dist/federation/scoring-node");

export const acquireContextNotesArtifacts = (port = 3107) =>
  acquireArtifacts(port, "../dist/federation/context-notes-node");

export const acquireContextPolicyArtifacts = (port = 3108) =>
  acquireArtifacts(port, "../dist/federation/context-policy-node");

export const acquireThreadPolicyArtifacts = (port = 3109) =>
  acquireArtifacts(port, "../dist/federation/thread-policy-node");

export const acquireThreadRoutingArtifacts = (port = 3110) =>
  acquireArtifacts(port, "../dist/federation/thread-routing-node");

export const acquireThreadContinuationArtifacts = (port = 3111) =>
  acquireArtifacts(port, "../dist/federation/thread-continuation-node");

export const acquireServiceProviderArtifacts = (port = 3114) =>
  acquireArtifacts(port, "../dist/federation/service-provider-node");

export const acquireServiceConsumerArtifacts = (port = 3115) =>
  acquireArtifacts(port, "../dist/federation/service-consumer-node");
export const acquirePreviewArtifacts = (port = 3112) =>
  acquireArtifacts(port, "../dist/federation/preview-node");

/** Promise adapter for the existing packaged-app script; every server resource belongs to this scope. */
export async function serveThreadContextArtifacts(port = 3103) {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const artifact = await Effect.runPromise(
      acquireThreadContextArtifacts(port).pipe(
        Scope.provide(scope),
        Effect.provide(NodeServices.layer),
      ),
    );
    return { ...artifact, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}

export async function serveTransactionArtifacts(port = 3104) {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const artifact = await Effect.runPromise(
      acquireTransactionArtifacts(port).pipe(
        Scope.provide(scope),
        Effect.provide(NodeServices.layer),
      ),
    );
    return { ...artifact, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}

export async function serveScoringArtifacts(port = 3105) {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const artifact = await Effect.runPromise(
      acquireScoringArtifacts(port).pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
    );
    return { ...artifact, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}
