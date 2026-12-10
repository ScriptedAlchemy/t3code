import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PullRequestOperationError,
  PullRequestRevisionFileInput,
  type EnvironmentId,
  type PullRequestRef,
} from "@t3tools/contracts";
import type { PullRequestRevisionFile } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";
import { useInsertionEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

const validPath = Schema.is(PullRequestRevisionFileInput.fields.path);
const validRevision = Schema.is(PullRequestRevisionFileInput.fields.commit);
const isOperationError = Schema.is(PullRequestOperationError);

/**
 * Reads one file from the selected revision for a federated review layout.
 *
 * The returned callback is stable and safe for a plugin to retain. It resolves
 * `inactive` once the review scope that created it unmounts, so a retained
 * callback can never read against a different pull request or commit.
 */
export function useReviewRevisionFile(
  reference: PullRequestRef,
  environmentId: EnvironmentId,
  revision: string | null,
  supported: boolean,
) {
  const read = useAtomCommand(pullRequestEnvironment.readRevisionFile, { reportFailure: false });
  const lifetime = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke in-flight and retained plugin reads before the next scope's layout effects
  useInsertionEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
    };
  }, []);
  return useStableCallback(async (path: string): Promise<PullRequestRevisionFile> => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return { status: "inactive" };
    if (!supported || !validRevision(revision)) return { status: "unavailable" };
    if (!validPath(path)) return { status: "invalid-path" };
    const result = await read(
      { environmentId, input: { ...reference, commit: revision, path } },
      { signal },
    );
    if (signal.aborted) return { status: "inactive" };
    if (result._tag === "Success") {
      const value = result.value;
      return "text" in value
        ? { status: "ok", revision, text: value.text }
        : { status: value.status };
    }
    const error = squashAtomCommandFailure(result);
    return {
      status: isOperationError(error) && error.reason === "not-found" ? "unavailable" : "failed",
    };
  });
}
