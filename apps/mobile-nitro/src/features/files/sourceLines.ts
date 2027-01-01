import type { ReviewRenderableLineRow } from "../review/reviewModel.ts";

// Pure, so a file's source lines are read the same way by the view and by code without native modules.
export function sourceLineRowId(index: number): string {
  return `source-line:${index}`;
}

export function splitSourceFileLines(contents: string): ReadonlyArray<string> {
  return contents.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
}

export function buildSourceCommentLines(
  lines: ReadonlyArray<string>,
): ReadonlyArray<ReviewRenderableLineRow> {
  return lines.map((content, index) => ({
    kind: "line",
    id: sourceLineRowId(index),
    change: "context",
    oldLineNumber: index + 1,
    newLineNumber: index + 1,
    oldPosition: index + 1,
    newPosition: index + 1,
    content,
    additionTokenIndex: null,
    deletionTokenIndex: null,
    comparison: null,
  }));
}
