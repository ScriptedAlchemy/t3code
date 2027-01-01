import type { FilePreviewQuoteRange } from "@t3tools/client-runtime/pluginRuntime/filePreviewQuote";
import {
  buildReviewCommentTarget,
  FILE_COMMENT_SECTION_TITLE,
} from "@t3tools/shared/reviewCommentFormat";

import type { ReviewCommentTarget } from "../review/reviewCommentSelection";
import { buildNativeSourceCommentData } from "./nativeSourceFileAdapter";
import { prepareSourceFileDocument } from "./source-file-document";

/**
 * The quote the native viewer would make of these lines, built from this client's own read of the
 * file. Null for lines the read does not have, so a page never quotes past what the client shows.
 */
export function composedFileQuoteTarget(
  relativePath: string,
  contents: string,
  range: FilePreviewQuoteRange,
): ReviewCommentTarget | null {
  const { lines } = prepareSourceFileDocument(contents);
  if (range.endLine > lines.length) return null;
  const rows = buildNativeSourceCommentData(relativePath, lines).commentTargetsByRowId;
  const anchor = rows.values().next().value;
  if (anchor === undefined) return null;
  return buildReviewCommentTarget(
    {
      sectionId: `file:${relativePath}`,
      sectionTitle: FILE_COMMENT_SECTION_TITLE,
      filePath: relativePath,
      lines: anchor.lines,
    },
    range.startLine - 1,
    range.endLine - 1,
  );
}
