import type { FilePreviewQuoteRange } from "@t3tools/client-runtime/pluginRuntime/filePreviewQuote";
import {
  buildReviewCommentTarget,
  FILE_COMMENT_SECTION_TITLE,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";

import { buildSourceCommentLines, splitSourceFileLines } from "./sourceLines.ts";

/**
 * The quote the native source view would make of these lines, built from this client's own read of
 * the file. Null for lines the read does not have, so a page never quotes past what the client shows.
 */
export function composedFileQuoteTarget(
  path: string,
  contents: string,
  range: FilePreviewQuoteRange,
): ReviewCommentTarget<ReturnType<typeof buildSourceCommentLines>[number]> | null {
  const lines = buildSourceCommentLines(splitSourceFileLines(contents));
  if (range.endLine > lines.length) return null;
  return buildReviewCommentTarget(
    { sectionId: `file:${path}`, sectionTitle: FILE_COMMENT_SECTION_TITLE, filePath: path, lines },
    range.startLine - 1,
    range.endLine - 1,
  );
}
