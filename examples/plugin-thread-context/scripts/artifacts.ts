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

const artifactDirectories = {
  node: "federation/node",
  "thread-policy-node": "thread-policy/node",
  "thread-routing-node": "thread-routing/node",
  "thread-continuation-node": "thread-continuation/node",
  "policy-recovery-node": "policy-recovery/node",
  "context-notes-node": "context/notes-node",
  "context-policy-node": "context/policy-node",
  "context-memory-node": "context/memory-node",
};

const acquireArtifacts = Effect.fn("ThreadContextArtifacts.acquire")(function* (
  port: number,
  rootPath: string,
  mounts: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* path.fromFileUrl(new URL("../dist", import.meta.url));
  const dist = yield* fs.realPath(directory);
  const mainRoot = path.join(dist, rootPath);
  yield* fs.access(path.join(mainRoot, "mf-manifest.json"));
  const withinRoot = (root: string, file: string) => {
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
        const pathname = decoded.value;
        const mount = Object.entries(mounts).find(([name]) => pathname.startsWith(`/${name}/`));
        const root = mount ? path.join(dist, mount[1]) : mainRoot;
        const file = mount ? pathname.slice(mount[0].length + 1) : pathname;
        const requested = path.resolve(root, `.${file}`);
        if (!withinRoot(root, requested)) return HttpServerResponse.empty({ status: 404 });
        const real = yield* fs.realPath(requested).pipe(Effect.option);
        if (Option.isNone(real) || !withinRoot(root, real.value))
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

export const acquireThreadContextArtifacts = (
  port = 3103,
  target: keyof typeof artifactDirectories = "node",
) =>
  acquireArtifacts(
    port,
    artifactDirectories[target],
    target === "node" ? { transaction: "transaction/node", scoring: "scoring/node" } : {},
  );

export const acquirePreviewArtifacts = (port: number) => acquireArtifacts(port, "preview/node");

export const serveThreadContextArtifacts = (
  port = 3103,
  target: keyof typeof artifactDirectories = "node",
) => serveArtifacts(acquireThreadContextArtifacts(port, target));

/** Promise adapter for the packaged-app scripts; every server resource belongs to this scope. */
async function serveArtifacts(acquire: ReturnType<typeof acquireArtifacts>) {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const artifact = await Effect.runPromise(
      acquire.pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
    );
    return { ...artifact, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}
