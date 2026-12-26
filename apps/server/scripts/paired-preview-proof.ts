// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind the production routes to an ephemeral loopback port.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId, type AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  type PluginPreviewSessionInput,
} from "@t3tools/contracts/pluginPreview";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Auth from "../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../src/auth/http.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as FeaturePreviewHttp from "../src/plugins/FeaturePreviewHttp.ts";

class PairingApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.metadata) {}
class PairingProofError extends Schema.TaggedError<PairingProofError>()("PairingProofError", {
  stage: Schema.String,
}) {}

const decodeMatch = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Literal("matched"),
      mediaId: Schema.String,
      sha256: Schema.String,
    }),
  ),
);

const metadata = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const { getEnvironmentId } = yield* ServerEnvironment.ServerEnvironmentIdentity;
    return handlers.handle("descriptor", () =>
      Effect.map(getEnvironmentId, (environmentId) => ({
        environmentId,
        label: "Preview proof",
        serverVersion: "0.0.0",
        platform: { os: "unknown" as const, arch: "other" as const },
        capabilities: { repositoryIdentity: false },
      })),
    );
  }),
);
const routes = Layer.mergeAll(
  HttpApiBuilder.layer(PairingApi).pipe(
    Layer.provide(metadata),
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
  FeaturePreviewHttp.layer,
);
const server = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
);

export const checkPairedViewer = Effect.fn("checkPairedViewer")(
  function* (
    input: PluginPreviewSessionInput,
    bytes: Uint8Array,
    mediaId: string,
    viewer: { readonly sessionId: AuthSessionId; readonly mediaTicket: string },
  ) {
    const address = (yield* HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress")
      return yield* new PairingProofError({ stage: "socket" });
    const auth = yield* Auth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const path = yield* Path.Path;
    const script = yield* path.fromFileUrl(
      new URL("../../../packages/client-runtime/scripts/check-remote-preview.ts", import.meta.url),
    );
    const executable = yield* HostProcess.ExecutablePath;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Digest.Digest;
    const digest = Buffer.from(yield* crypto.digest(Digest.sha256, bytes)).toString("hex");
    const { credential } = yield* auth.issuePairingCredential({
      scopes: [AuthOrchestrationReadScope],
    });
    const { token: expiredTicket } = yield* sessions.issueWebSocketToken(viewer.sessionId, {
      audience: "media",
      ttl: Duration.zero,
    });
    const mediaBase = "http://127.0.0.1:" + address.port + PLUGIN_PREVIEW_MEDIA_PATH;
    const args = [
      script,
      mediaBase,
      input.environmentId,
      input.threadId,
      input.sessionId,
      input.incarnation,
      digest,
    ];
    const run = Effect.fnUntraced(function* (env: Record<string, string>) {
      const child = yield* spawner.spawn(
        ChildProcess.make(executable, args, {
          detached: false,
          extendEnv: false,
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
        }),
      );
      const [code, output, diagnostic] = yield* Effect.all(
        [
          child.exitCode,
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        ],
        { concurrency: 3 },
      );
      if (code !== 0) {
        const stage = diagnostic.match(/^Viewer proof failed at ([a-z-]+)\.$/m)?.[1];
        return yield* new PairingProofError({ stage: stage ?? "viewer-process" });
      }
      const match = yield* decodeMatch(output).pipe(Effect.result);
      if (match._tag === "Failure") return yield* new PairingProofError({ stage: "viewer-result" });
      if (match.success.mediaId !== mediaId || match.success.sha256 !== digest)
        return yield* new PairingProofError({ stage: "viewer-image" });
    }, Effect.scoped);
    yield* run({ T3_PREVIEW_PAIRING_CREDENTIAL: credential });
    yield* run({ T3_PREVIEW_MEDIA_TICKET: viewer.mediaTicket });
    const expectDenied = Effect.fnUntraced(function* (
      selected: PluginPreviewSessionInput,
      wsTicket: string,
      status: number,
      stage: string,
    ) {
      const response = yield* HttpClient.get(mediaBase + "/frame", {
        urlParams: { ...selected, wsTicket },
      }).pipe(Effect.result);
      if (response._tag === "Failure" || response.success.status !== status)
        return yield* new PairingProofError({ stage });
    });
    yield* expectDenied(
      { ...input, threadId: ThreadId.make("other-paired-thread") },
      viewer.mediaTicket,
      404,
      "wrong-thread",
    );
    yield* expectDenied(
      { ...input, incarnation: "stale-incarnation" },
      viewer.mediaTicket,
      404,
      "stale-incarnation",
    );
    yield* expectDenied(input, expiredTicket, 401, "expired-ticket");
  },
  Effect.provide(Layer.merge(server, FetchHttpClient.layer)),
  Effect.scoped,
);
