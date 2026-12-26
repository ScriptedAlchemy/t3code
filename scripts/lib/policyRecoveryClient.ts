import * as NodeWS from "@effect/platform-node/NodeWS";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

const Ticket = Schema.Struct({ ticket: Schema.String });

const acquire = Effect.fn("PolicyRecoveryClient.acquire")(function* (
  origin: string,
  token: string,
) {
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Ticket)),
    Effect.provide(FetchHttpClient.layer),
  );
  const url = new URL("/ws", origin.replace(/^http/, "ws"));
  url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
  url.searchParams.set("wsTicket", ticket);
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(url.href)),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

/** One authenticated connection to a packaged backend, with the public reads the check compares. */
export async function connectPolicyRecoveryClient(origin: string, token: string) {
  const scope = await Effect.runPromise(Scope.make());
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  try {
    const rpc = await Effect.runPromise(acquire(origin, token).pipe(Scope.provide(scope)));
    const { environment } = await Effect.runPromise(rpc[WS_METHODS.serverGetConfig]({}));
    const scopeOf = (projectId: ProjectId, threadId: ThreadId) => ({
      environmentId: environment.environmentId,
      projectId,
      threadId,
    });
    return {
      rpc,
      environmentId: environment.environmentId,
      scopeOf,
      projection: (threadId: ThreadId) =>
        Effect.runPromise(rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId })),
      approvals: (projectId: ProjectId, threadId: ThreadId) =>
        Effect.runPromise(
          rpc[ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals]({
            scope: scopeOf(projectId, threadId),
          }),
        ),
      policy: (projectId: ProjectId, threadId: ThreadId) =>
        Effect.runPromise(
          rpc[ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy]({
            scope: scopeOf(projectId, threadId),
          }),
        ),
      close,
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}

export type PolicyRecoveryClient = Awaited<ReturnType<typeof connectPolicyRecoveryClient>>;
