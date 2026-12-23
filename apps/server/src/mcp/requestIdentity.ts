import { CommandId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";

import { ThreadManagementRequestKeyReusedError } from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * The scope that owns a retry. A restarted provider gets a new session, so a thread's agent retries
 * as its thread; keyed by session, the retry would do the work again. Use this only where a replay
 * is compared with its first request: an agent may pick the same key again in a later session.
 */
export const retryOwner = <Scope extends McpInvocationScope>(scope: Scope): Scope =>
  scope.thread === undefined
    ? scope
    : { ...scope, requestNamespace: `thread:${scope.thread.threadId}` };

/** Refuses a key whose first request is not known to have asked for this one. */
export const requestKeyReused = (
  commandId = CommandId.make("request-key"),
  firstRequest: ThreadManagementRequestKeyReusedError["firstRequest"] = "different",
) =>
  Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: new ThreadManagementRequestKeyReusedError({ commandId, firstRequest }).message,
    }),
  );

const encodeParts = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/** Provider credentials change on restart; the caller's thread owns its retry keys. */
export const requestIdentity = Effect.fn("mcp.requestIdentity")(function* (
  scope: McpInvocationScope,
  operation: string,
  clientRequestId: string,
) {
  const crypto = yield* Digest.Digest;
  const caller =
    scope.thread === undefined
      ? ["client", scope.requestNamespace]
      : ["thread", scope.thread.threadId];
  const encoded = yield* encodeParts([
    scope.environmentId,
    ...caller,
    operation,
    clientRequestId,
  ]).pipe(Effect.orDie);
  return Hex.encode(
    yield* crypto.digest(Digest.sha256, new TextEncoder().encode(encoded)).pipe(Effect.orDie),
  );
});
