import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { Socket } from "effect/socket";

/** Node can authenticate every upgrade with the same bearer session as the harness HTTP client. */
export const makeEnvironmentRpcSocket = (origin: string, token: string) =>
  Socket.makeWebSocket(
    // A captured five-minute ticket expires during slow native startup and cannot reconnect.
    `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
