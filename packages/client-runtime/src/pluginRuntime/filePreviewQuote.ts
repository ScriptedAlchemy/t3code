import type { FilePreviewMount } from "./protocol.ts";

/** One-based, inclusive lines of the file a preview mount carries. */
export interface FilePreviewQuoteRange {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * The lines a file preview page may quote: only on a mount the client lets quote, and only lines of
 * the text the client sent. The page names lines and never text, so the client quotes its own read.
 */
export function filePreviewQuoteRange(
  mount: Pick<FilePreviewMount, "canQuote" | "data">,
  startLine: number,
  endLine: number,
): FilePreviewQuoteRange | null {
  if (!mount.canQuote) return null;
  // A final newline ends the last line; it does not start one the page could quote.
  const lineCount = mount.data.text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;
  if (startLine < 1 || endLine < startLine || endLine > lineCount) return null;
  return { startLine, endLine };
}
