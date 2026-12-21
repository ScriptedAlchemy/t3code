// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind the production routes to an ephemeral loopback port.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  PluginPreviewSessionInput,
  type AuthSessionId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Auth from "../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../src/auth/http.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as FeaturePreviewHttp from "../src/plugins/FeaturePreviewHttp.ts";

class PairingApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
class PairingProofError extends Schema.TaggedError<PairingProofError>()("PairingProofError", {
  stage: Schema.String,
}) {}

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(PluginPreviewSessionInput));
const encodeCredentials = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String, expiredTicket: Schema.String })),
);

const routes = Layer.mergeAll(
  HttpApiBuilder.layer(PairingApi).pipe(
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
    viewerSessionId: AuthSessionId,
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
    const { token: expiredTicket } = yield* sessions.issueWebSocketToken(viewerSessionId, {
      audience: "media",
      ttl: Duration.zero,
    });
    const selected = yield* encodeInput(input);
    const credentials = yield* encodeCredentials({ credential, expiredTicket });
    const child = yield* spawner.spawn(
      ChildProcess.make(
        executable,
        [script, "http://127.0.0.1:" + address.port, selected, mediaId, digest],
        {
          detached: false,
          extendEnv: false,
          stdin: Stream.make(new TextEncoder().encode(credentials)),
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
        },
      ),
    );
    const [code, diagnostic] = yield* Effect.all(
      [child.exitCode, child.stderr.pipe(Stream.decodeText(), Stream.mkString)],
      { concurrency: 2 },
    );
    if (code !== 0) {
      const stage = diagnostic.match(/^Viewer proof failed at ([a-z-]+)\.$/m)?.[1];
      return yield* new PairingProofError({ stage: stage ?? "viewer-process" });
    }
  },
  Effect.provide(server),
  Effect.scoped,
);
