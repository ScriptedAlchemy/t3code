import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { describe, expect, it } from "@rstest/core";

import {
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  pullRequestRevealTarget,
  pullRequestRevisionFile,
} from "./pullRequestCodeView.ts";

const text = "one\ntwo changed\nthree\n";
// `git hash-object` of `text`: the blob a trusted read must match.
const blob = "289bbdaa210949cf5dce0494e5c5dc22e0ea4a39";
const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..289bbda 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " one",
  "-two",
  "+two changed",
  " three",
  "",
].join("\n");

describe("pull request code view mounts", () => {
  const parsed = parsePatchFiles(patch)[0]!.files[0]!;
  const file = {
    path: "src/a.ts",
    previousPath: null,
    changeType: parsed.type,
    additions: 1,
    deletions: 1,
    newObjectId: parsed.newObjectId,
    hunks: parsed.hunks,
  };

  it("carries changed ranges, unresolved threads and the side of each path", () => {
    const mount = pullRequestCodeViewMount({
      contributionId: "t3/pr-lens/diagrams",
      environmentId: "env",
      url: "https://github.com/o/r/pull/1",
      headOid: "h".repeat(40),
      commitOid: null,
      files: [file],
      hasMoreFiles: false,
      reviewThreads: [
        { path: "src/a.ts", isResolved: false },
        { path: "src/a.ts", isResolved: true },
        { path: "src/b.ts", isResolved: false },
      ],
      reviewThreadsTruncated: true,
      canQueryProjectCode: true,
    });
    expect(mount.props.files).toEqual([
      {
        path: "src/a.ts",
        pathSide: "right",
        changedRanges: [
          { side: "left", startLine: 2, endLine: 2 },
          { side: "right", startLine: 2, endLine: 2 },
        ],
        additions: 1,
        deletions: 1,
        unresolvedThreads: 1,
      },
    ]);
    expect(mount.props.reviewThreadsTruncated).toBe(true);
  });

  it("trusts a whole-file read only when it matches the patch's blob", async () => {
    expect(parsed.newObjectId).toBe(blob.slice(0, 7));
    expect(
      pullRequestRevisionFile({
        text,
        newObjectId: parsed.newObjectId,
        commitOid: null,
        headOid: "h".repeat(40),
      }),
    ).toEqual({ status: "ok", revision: "h".repeat(40), text });
    expect(
      pullRequestRevisionFile({
        text: "moved on\n",
        newObjectId: parsed.newObjectId,
        commitOid: null,
        headOid: "h".repeat(40),
      }),
    ).toEqual({ status: "ok", revision: null, text: "moved on\n" });
    const handlers = pullRequestCodeViewHandlers({
      isShown: () => true,
      commitOid: null,
      headOid: "h".repeat(40),
      readChangedFile: async () => ({ text, newObjectId: file.newObjectId }),
      reveal: async () => "accepted",
      projectCode: {
        freshness: false,
        affected: false,
        query: async () => ({ ok: true, value: 0 }),
      },
      readFeature: async () => ({ ok: false, code: "forbidden" }),
    });
    expect(
      await handlers["pullRequest.readRevisionFile"]!(
        { path: "src/a.ts" },
        new AbortController().signal,
      ),
    ).toEqual({ status: "ok", revision: "h".repeat(40), text });
  });

  it("opens the client's diff at a real line of a loaded file", () => {
    expect(pullRequestRevealTarget([file], "src/a.ts", { side: "right", line: 2 })).toEqual({
      status: "accepted",
      path: "src/a.ts",
      focus: { side: "new", start: 2, end: 2 },
    });
    expect(pullRequestRevealTarget([file], "src/a.ts", { side: "left", line: 0 })).toEqual({
      status: "invalid-line",
    });
    expect(pullRequestRevealTarget([file], "src/missing.ts", undefined)).toEqual({
      status: "unavailable",
    });
  });
});
