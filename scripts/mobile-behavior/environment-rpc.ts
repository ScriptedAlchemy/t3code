import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { Socket } from "effect/socket";

/** Node can authenticate every upgrade with the same bearer session as the harness HTTP client. */
export const makeEnvironmentRpcSocket = (origin: string, token: string) =>
  Socket.makeWebSocket(
    // A captured five-minute ticket expires during slow native startup and cannot reconnect.
    `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`,
    { headers: { authorization: `Bearer ${token}` } },
  );

/**
 * Effect's default drops the socket, and fails every in-flight call, after five silent seconds.
 * A busy hosted runner's server can stall that long while it launches a thread, so allow the same
 * 15 seconds as the app's own client (`PING_TIMEOUT` in client-runtime's rpc/protocol.ts).
 */
export const ENVIRONMENT_RPC_PROTOCOL_OPTIONS = { pingTimeout: "15 seconds" } as const;
