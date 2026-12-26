import { assert, describe, it } from "effect-rstest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import { ThreadPolicyRefusal } from "@t3tools/contracts/threadPolicy";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
} from "./Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("explains missing policy code through dispatch wrappers without exposing plugin diagnostics", () => {
    const refusal = Object.assign(
      new ThreadPolicyRefusal({
        threadId: ThreadId.make("thread:policy"),
        reason: "unavailable",
      }),
      { cause: new Error("private-plugin-config") },
    );
    const message = userFacingDispatchErrorMessage({
      message: "Failed to dispatch orchestration V2 command",
      cause: refusal,
    });

    assert.include(message, "selected thread policy is unavailable");
    assert.include(message, "Restore its plugin");
    assert.include(message, "Thread history and Stop remain available");
    assert.notInclude(message, "private-plugin-config");
  });

  it("keeps stale selection and unfinished-work refusals actionable", () => {
    const stale = userFacingDispatchErrorMessage(
      new ThreadPolicyRefusal({
        threadId: ThreadId.make("thread:policy"),
        reason: "stale-binding",
        expectedRevision: 1,
        actualRevision: 2,
      }),
    );
    const busy = userFacingDispatchErrorMessage(
      new ThreadPolicyRefusal({
        threadId: ThreadId.make("thread:policy"),
        reason: "busy",
      }),
    );

    assert.include(stale, "Refresh the thread and retry");
    assert.include(busy, "unfinished work");
    assert.include(busy, "resolve pending approvals");
  });

  it("keeps unknown SQL failures contextual without exposing driver text or parameters", () => {
    const cause = Object.assign(new Error("private-query-data"), { errcode: 1 });
    const error = new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause) });
    const message = userFacingDispatchErrorMessage({
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(error),
    });

    assert.include(message, "server could not complete this database request");
    assert.include(message, "server logs");
    assert.notInclude(message, "private-query-data");
  });
});

describe("OrchestrationV2DispatchCommandError", () => {
  // Clients keep a message's ids after any other failure, which can follow an accepted message.
  it("tells a client over the wire what a command's receipt says", () => {
    const wire = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
    const command = { commandId: CommandId.make("command"), commandType: "message.dispatch" };
    const names = [
      new OrchestratorCommandPreviouslyRejectedError({ ...command, detail: "No." }),
      new OrchestratorCommandIdConflictError({
        ...command,
        receiptThreadId: ThreadId.make("thread:one"),
        commandThreadId: ThreadId.make("thread:two"),
      }),
    ].map((cause) => {
      const error = new OrchestrationV2DispatchCommandError({ ...command, message: "No.", cause });
      const sent = JSON.stringify(Schema.encodeUnknownSync(wire)(error));
      const received = Schema.decodeUnknownSync(wire)(JSON.parse(sent));
      return received.cause instanceof Error ? received.cause.name : null;
    });
    assert.deepEqual(names, [
      "OrchestratorCommandPreviouslyRejectedError",
      "OrchestratorCommandIdConflictError",
    ]);
  });
});
