import type {
  FilePreviewActionsFile,
  FilePreviewActionsRead,
} from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";
import type * as Cause from "effect/Cause";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

/**
 * The file actions screen's own read. Until the screen has asked again, and while that read is in
 * flight, an earlier answer is not this read's answer, so nothing reaches the plugin.
 */
export function filePreviewActionsRead<E>(
  result: AsyncResult.AsyncResult<FilePreviewActionsFile, E>,
  requested: boolean,
  describe: (cause: Cause.Cause<E>) => string,
): FilePreviewActionsRead {
  if (!requested || result.waiting) return { status: "reading" };
  if (result._tag === "Success") return { status: "read", file: result.value };
  if (result._tag === "Failure") return { status: "failed", message: describe(result.cause) };
  return { status: "reading" };
}
