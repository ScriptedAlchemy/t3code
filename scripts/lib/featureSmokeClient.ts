import * as NodeWS from "@effect/platform-node/NodeWS";
import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

class FeatureSmokeClientError extends Schema.TaggedError<FeatureSmokeClientError>()(
  "FeatureSmokeClientError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const RuntimeState = Schema.fromJsonString(Schema.Struct({ origin: Schema.String }));
const decodeRuntimeState = Schema.decodeUnknownEffect(RuntimeState);

export const readFeatureSmokeEnvironmentId = Effect.fn("FeatureSmokeClient.environmentId")(
  function* (t3Home: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { origin } = yield* decodeRuntimeState(
      yield* fs.readFileString(path.join(t3Home, "userdata/server-runtime.json")),
    );
    const descriptor = yield* HttpClient.execute(
      HttpClientRequest.get(`${origin}/.well-known/t3/environment`),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: EnvironmentId })),
      ),
      Effect.provide(FetchHttpClient.layer),
    );
    return descriptor.environmentId;
  },
);

export const acquireFeatureSmokeClient = Effect.fn("FeatureSmokeClient.acquire")(function* (
  t3Home: string,
  label = "packaged-composition-smoke",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../../", import.meta.url));
  const { origin } = yield* decodeRuntimeState(
    yield* fs.readFileString(path.join(t3Home, "userdata/server-runtime.json")),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const executable = yield* HostProcess.ExecutablePath;
  const issued = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        executable,
        [
          "apps/server/src/bin.ts",
          "auth",
          "session",
          "issue",
          "--token-only",
          "--label",
          label,
          "--ttl",
          "15 minutes",
          "--base-dir",
          t3Home,
        ],
        {
          cwd: root,
          env: { PATH: environment.PATH, HOME: environment.HOME },
          extendEnv: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* new FeatureSmokeClientError({
        stage: "issue temporary session",
        cause: stderr,
      });
    return stdout.trim();
  }).pipe(Effect.scoped);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(issued),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});
