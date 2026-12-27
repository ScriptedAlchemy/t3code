import { expect, it } from "effect-rstest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("rejects malformed retry keys before delegation or thread sends encode command IDs", () => {
  const delegate = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.delegate_task.parametersSchema,
  );
  const send = Schema.decodeUnknownExit(OrchestratorToolkit.tools.t3_thread_send.parametersSchema);
  const list = Schema.decodeUnknownExit(OrchestratorToolkit.tools.t3_thread_list.parametersSchema);
  for (const clientRequestId of ["retry-\ud800", "retry-\udc00", "retry-🐦"]) {
    const valid = clientRequestId === "retry-🐦";
    expect(Exit.isSuccess(list({ clientRequestId }))).toBe(true);
    expect(Exit.isSuccess(delegate({ task: "Review", clientRequestId }))).toBe(valid);
    expect(Exit.isSuccess(send({ threadId: "child", message: "Review", clientRequestId }))).toBe(
      valid,
    );
  }
});
