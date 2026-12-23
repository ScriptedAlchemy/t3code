import { CommandId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";

import {
  ThreadManagementRequestKeyReusedError,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

/** A restarted provider gets a new session, so a thread's agent retries as its thread. */
export const threadOwner = <Scope extends McpInvocationScope>(scope: Scope): Scope =>
  scope.thread === undefined
    ? scope
    : { ...scope, requestNamespace: `thread:${scope.thread.threadId}` };

/**
 * The scope that owns a retry of `commandIdFor`. An agent may pick a simple key such as "1" again in
 * a later session, where the old answer would pass for new work. So a key its thread's agent
 * already had answered in an earlier session counts as unused, and the next use gets its own ID.
 */
export const retryOwner = Effect.fn("mcp.retryOwner")(function* <Scope extends McpInvocationScope>(
  threads: Pick<ThreadManagementServiceShape, "answeredInEarlierSession">,
  scope: Scope,
  commandIdFor: (owner: Scope) => CommandId,
) {
  if (scope.thread === undefined) return scope;
  const first = threadOwner(scope);
  let owner = first;
  for (
    let use = 2;
    yield* threads.answeredInEarlierSession({
      commandId: commandIdFor(owner),
      callerThreadId: scope.thread.threadId,
      sessionStartedAt: scope.issuedAt,
    });
    use += 1
  )
    owner = { ...first, requestNamespace: `${first.requestNamespace}:${use}` };
  return owner;
});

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
