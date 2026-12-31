import type {
  FilePreviewActionsFile,
  FilePreviewActionsRead,
} from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";

/**
 * The file actions screen's own read. Until the screen has asked again, and while that read is in
 * flight, an earlier answer is not this read's answer, so nothing reaches the plugin.
 */
export function filePreviewActionsRead(
  query: {
    readonly successResult: { readonly value: FilePreviewActionsFile } | null;
    readonly isPending: boolean;
    readonly error: string | null;
  },
  requested: boolean,
): FilePreviewActionsRead {
  if (!requested) return { status: "reading" };
  if (query.successResult !== null) return { status: "read", file: query.successResult.value };
  if (!query.isPending && query.error !== null) return { status: "failed", message: query.error };
  return { status: "reading" };
}
