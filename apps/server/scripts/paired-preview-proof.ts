import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The proof binds the production routes to an ephemeral loopback TCP port.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  ThreadId,
  type PluginPreviewSessionInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as Auth from "../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../src/auth/http.ts";
import * as SecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewHttp from "../src/plugins/FeaturePreviewHttp.ts";
import * as FeaturePreviews from "../src/plugins/FeaturePreviews.ts";

class PairingApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
class PairingProofError extends Schema.TaggedError<
  PairingProofError,
  { readonly brand: unique symbol }
>()("PairingProofError", {
  stage: Schema.String,
}) {
  override get message() {
    return this.stage;
  }
}

export const checkPairedViewer = Effect.fn("checkPairedViewer")(function* (
  input: PluginPreviewSessionInput,
  bytes: Uint8Array,
  directory: string,
) {
  const registry = yield* FeaturePreviews.FeaturePreviews;
  const database = yield* SqlClient.SqlClient;
  const config = ServerConfig.layerTest(directory, directory);
  const authLayer = Auth.layer.pipe(
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, database)),
    Layer.provideMerge(SecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(input.environmentId),
      }),
    ),
    Layer.provideMerge(config),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
    Layer.provideMerge(NodeCrypto.layer),
  );
  const routes = Layer.mergeAll(
    HttpApiBuilder.layer(PairingApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    PreviewHttp.layer.pipe(Layer.provide(Layer.succeed(FeaturePreviews.FeaturePreviews, registry))),
  );
  const server = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(authLayer),
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
  );
  yield* Effect.gen(function* () {
    const address = (yield* HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress")
      return yield* new PairingProofError({ stage: "socket" });
    const auth = yield* Auth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const path = yield* Path.Path;
    const executable = yield* HostProcess.ExecutablePath;
    const script = yield* path.fromFileUrl(
      new URL("../../../packages/client-runtime/scripts/check-remote-preview.ts", import.meta.url),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Digest.Digest;
    const digest = Buffer.from(yield* crypto.digest(Digest.sha256, bytes)).toString("hex");
    const run = Effect.fn("checkPairedViewer.process")(function* (
      selected: PluginPreviewSessionInput,
      env: Record<string, string>,
      expected: "matched" | "ended" | "forbidden",
    ) {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          executable,
          [
            script,
            "http://127.0.0.1:" + address.port + "/api/plugin-preview",
            selected.environmentId,
            selected.threadId,
            selected.sessionId,
            selected.incarnation,
            digest,
          ],
          { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", forceKillAfter: "2 seconds" },
        ),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      yield* Effect.try({
        try: () => {
          if (expected === "matched") {
            NodeAssert.equal(code, 0);
            NodeAssert.ok(stdout.includes('"result":"matched"'));
            NodeAssert.ok(stdout.includes(digest));
          } else {
            NodeAssert.equal(code, 1);
            NodeAssert.ok(stderr.includes("Preview access " + expected + "."));
          }
        },
        catch: () => {
          // Surface only known diagnostics. Child output may include session or ticket details.
          const diagnostic =
            stderr.match(
              /^(?:(?:Pairing|Ticket) response HTTP [0-9]{3}|Preview access (?:ended|forbidden)|Invalid media ticket response|The host did not issue a paired browser session|The received image differs from the execution host's expected image|The remote preview did not return a frame within 20 seconds)\.$/m,
            )?.[0] ?? "Unexpected viewer output.";
          return new PairingProofError({
            stage: "viewer-" + expected + " exit=" + code + " " + diagnostic,
          });
        },
      });
    }, Effect.scoped);
    const paired = Effect.fnUntraced(function* () {
      const grant = yield* auth.issuePairingCredential({ scopes: [AuthOrchestrationReadScope] });
      return { T3_PREVIEW_PAIRING_CREDENTIAL: grant.credential, T3_PREVIEW_MEDIA_TICKET: "" };
    });
    yield* run(input, yield* paired(), "matched");
    yield* run(
      { ...input, threadId: ThreadId.make("other-paired-thread") },
      yield* paired(),
      "ended",
    );
    yield* run({ ...input, incarnation: "stale-incarnation" }, yield* paired(), "ended");
    const grant = yield* auth.issuePairingCredential({ scopes: [AuthOrchestrationReadScope] });
    const session = yield* auth.createBrowserSession(grant.credential, { deviceType: "desktop" });
    const verified = yield* sessions.verify(session.sessionToken);
    const expired = yield* sessions.issueWebSocketToken(verified.sessionId, {
      audience: "media",
      ttl: Duration.zero,
    });
    yield* run(
      input,
      { T3_PREVIEW_MEDIA_TICKET: expired.token, T3_PREVIEW_PAIRING_CREDENTIAL: "" },
      "forbidden",
    );
    yield* Console.log(
      "A separate viewer paired over HTTP, matched the source image, and rejected a wrong thread, stale incarnation and expired signed media ticket.",
    );
  }).pipe(Effect.provide(server.pipe(Layer.provideMerge(NodeServices.layer))), Effect.scoped);
});
