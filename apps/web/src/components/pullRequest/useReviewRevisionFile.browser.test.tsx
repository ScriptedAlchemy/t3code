import { EnvironmentId, type PullRequestRef } from "@t3tools/contracts";
import type { PullRequestRevisionFile } from "@t3tools/plugin-api/ui";
import * as Effect from "effect/Effect";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useReviewRevisionFile } from "./useReviewRevisionFile";

const commit = "a".repeat(40);
const reference: PullRequestRef = {
  projectId: "project" as PullRequestRef["projectId"],
  repository: "owner/repo",
  number: 1,
};
const environmentId = EnvironmentId.make("environment");

type Read = (path: string) => Promise<PullRequestRevisionFile>;

function Harness({
  revision,
  supported,
  onRead,
}: {
  readonly revision: string | null;
  readonly supported: boolean;
  readonly onRead: (read: Read) => void;
}) {
  const read = useReviewRevisionFile(reference, environmentId, revision, supported);
  onRead(read);
  return null;
}

describe("useReviewRevisionFile", () => {
  it("maps the revision file result and request shape", async () => {
    using readCommand = vi.spyOn(pullRequestEnvironment.readRevisionFile, "run");
    const reads: Read[] = [];
    readCommand
      .mockReturnValueOnce(Effect.succeed({ text: "export const answer = 42;\n" }))
      .mockReturnValueOnce(Effect.succeed({ status: "unavailable" }))
      .mockReturnValueOnce(Effect.succeed({ status: "too-large" }));
    await using _screen = await render(
      <Harness revision={commit} supported onRead={(read) => reads.push(read)} />,
      { router: false }, // a bare hook host; no routes are involved
    );
    const read = reads.at(-1)!;

    await expect(read("src/answer.ts")).resolves.toEqual({
      status: "ok",
      revision: commit,
      text: "export const answer = 42;\n",
    });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "unavailable" });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "too-large" });

    expect(readCommand).toHaveBeenCalledTimes(3);
    const [, value] = readCommand.mock.calls[0]!;
    expect(value).toEqual({
      environmentId,
      input: { ...reference, commit, path: "src/answer.ts" },
    });
  });

  it("rejects unsupported, unselected, and invalid requests without a call", async () => {
    using readCommand = vi.spyOn(pullRequestEnvironment.readRevisionFile, "run");
    const reads: Read[] = [];
    await using screen = await render(
      <Harness revision={commit} supported={false} onRead={(read) => reads.push(read)} />,
      { router: false }, // a bare hook host; no routes are involved
    );
    await expect(reads.at(-1)!("src/answer.ts")).resolves.toEqual({ status: "unavailable" });

    await screen.rerender(
      <Harness revision={null} supported onRead={(read) => reads.push(read)} />,
    );
    await expect(reads.at(-1)!("src/answer.ts")).resolves.toEqual({ status: "unavailable" });

    await screen.rerender(
      <Harness revision={commit} supported onRead={(read) => reads.push(read)} />,
    );
    for (const path of [
      "../secret",
      "/etc/passwd",
      "https://github.com/owner/repo",
      "a//b",
      "C:\\report.json",
    ]) {
      await expect(reads.at(-1)!(path)).resolves.toEqual({ status: "invalid-path" });
    }
    expect(readCommand).not.toHaveBeenCalled();
  });

  it("reports a failed call and treats a commit the pull request does not list as unavailable", async () => {
    using readCommand = vi.spyOn(pullRequestEnvironment.readRevisionFile, "run");
    const { PullRequestOperationError, EnvironmentAuthorizationError } =
      await import("@t3tools/contracts");
    const reads: Read[] = [];
    readCommand
      .mockReturnValueOnce(
        Effect.fail(
          new PullRequestOperationError({ operation: "readRevisionFile", detail: "boom" }),
        ),
      )
      .mockReturnValueOnce(
        Effect.fail(
          new EnvironmentAuthorizationError({
            message: "denied",
            requiredScope: "orchestration:read",
          }),
        ),
      )
      .mockReturnValueOnce(Effect.die(new Error("socket closed")));
    await using _screen = await render(
      <Harness revision={commit} supported onRead={(read) => reads.push(read)} />,
      { router: false }, // a bare hook host; no routes are involved
    );
    const read = reads.at(-1)!;

    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });

    readCommand.mockReturnValueOnce(
      Effect.fail(
        new PullRequestOperationError({
          operation: "readRevisionFile",
          detail: "This commit is not part of the change request.",
          reason: "not-found",
        }),
      ),
    );
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "unavailable" });
  });

  it("resolves inactive for a callback retained past its scope and drops its in-flight read", async () => {
    using readCommand = vi.spyOn(pullRequestEnvironment.readRevisionFile, "run");
    const reads: Read[] = [];
    let finishRead = () => {};
    let transportSignal: AbortSignal | undefined;
    readCommand.mockReturnValue(
      Effect.promise(
        (signal) =>
          new Promise<{ text: string }>((resolve) => {
            transportSignal = signal;
            finishRead = () => resolve({ text: "late" });
          }),
      ),
    );
    await using stack = new AsyncDisposableStack();
    const screen = stack.use(
      await render(
        <StrictMode>
          <Harness revision={commit} supported onRead={(read) => reads.push(read)} />
        </StrictMode>,
        { router: false }, // a bare hook host; no routes are involved
      ),
    );
    const retained = reads.at(-1)!;
    const pending = retained("src/answer.ts");
    await vi.waitFor(() => expect(transportSignal?.aborted).toBe(false));
    await screen.unmount();
    await vi.waitFor(() => expect(transportSignal?.aborted).toBe(true));
    // The transport settles after the scope is gone; the late text must not leak out.
    finishRead();
    await expect(pending).resolves.toEqual({ status: "inactive" });
    await expect(retained("src/answer.ts")).resolves.toEqual({ status: "inactive" });
    expect(readCommand).toHaveBeenCalledTimes(1);
  });
});
