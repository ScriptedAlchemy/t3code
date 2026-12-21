import { assert, describe, it } from "@effect/vitest";
import { ThreadId, ThreadPolicyRefusal } from "@t3tools/contracts";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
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
    const error = new SqlError({ reason: classifySqliteError(cause) });
    const message = userFacingDispatchErrorMessage({
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(error),
    });

    assert.include(message, "server could not complete this database request");
    assert.include(message, "server logs");
    assert.notInclude(message, "private-query-data");
  });
});
