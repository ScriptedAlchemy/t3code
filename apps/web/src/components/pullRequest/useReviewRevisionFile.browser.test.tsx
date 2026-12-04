import { EnvironmentId, type PullRequestRef } from "@t3tools/contracts";
import type { PullRequestRevisionFile } from "@t3tools/plugin-api/ui";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useReviewRevisionFile } from "./useReviewRevisionFile";

const { runAtomCommand } = vi.hoisted(() => ({ runAtomCommand: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));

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

function setup() {
  runAtomCommand.mockReset();
}

describe("useReviewRevisionFile", () => {
  it("maps the revision file result and request shape", async () => {
    setup();
    const reads: Read[] = [];
    const results: Array<Record<string, unknown>> = [
      { text: "export const answer = 42;\n" },
      { status: "unavailable" },
      { status: "too-large" },
    ];
    runAtomCommand.mockImplementation(async () => AsyncResult.success(results.shift()));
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

    expect(runAtomCommand).toHaveBeenCalledTimes(3);
    const [, , value, options] = runAtomCommand.mock.calls[0]!;
    expect(value).toEqual({
      environmentId,
      input: { ...reference, commit, path: "src/answer.ts" },
    });
    expect(options).toMatchObject({ reportFailure: false });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects unsupported, unselected, and invalid requests without a call", async () => {
    setup();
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
    expect(runAtomCommand).not.toHaveBeenCalled();
  });

  it("reports a failed call and treats a commit the pull request does not list as unavailable", async () => {
    setup();
    const { Cause } = await import("effect");
    const { PullRequestOperationError, EnvironmentAuthorizationError } =
      await import("@t3tools/contracts");
    const reads: Read[] = [];
    const failures = [
      new PullRequestOperationError({ operation: "readRevisionFile", detail: "boom" }),
      new EnvironmentAuthorizationError({ message: "denied", requiredScope: "orchestration:read" }),
      new Error("socket closed"),
    ];
    runAtomCommand.mockImplementation(async () => {
      const error = failures.shift();
      return AsyncResult.failure(Cause.fail(error));
    });
    await using _screen = await render(
      <Harness revision={commit} supported onRead={(read) => reads.push(read)} />,
      { router: false }, // a bare hook host; no routes are involved
    );
    const read = reads.at(-1)!;

    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "failed" });

    runAtomCommand.mockImplementation(async () =>
      AsyncResult.failure(
        Cause.fail(
          new PullRequestOperationError({
            operation: "readRevisionFile",
            detail: "This commit is not part of the change request.",
            reason: "not-found",
          }),
        ),
      ),
    );
    await expect(read("src/answer.ts")).resolves.toEqual({ status: "unavailable" });
  });

  it("resolves inactive for a callback retained past its scope and drops its in-flight read", async () => {
    setup();
    const reads: Read[] = [];
    let finishRead = () => {};
    runAtomCommand.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = () => resolve(AsyncResult.success({ text: "late" }));
        }),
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
    const [, , , options] = runAtomCommand.mock.calls.at(-1)!;
    const signal = options.signal as AbortSignal;

    await screen.unmount();
    expect(signal.aborted).toBe(true);
    // The transport settles after the scope is gone; the late text must not leak out.
    finishRead();
    await expect(pending).resolves.toEqual({ status: "inactive" });
    await expect(retained("src/answer.ts")).resolves.toEqual({ status: "inactive" });
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
  });
});
