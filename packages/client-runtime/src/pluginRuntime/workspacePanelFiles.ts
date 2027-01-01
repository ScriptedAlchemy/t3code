import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PullRequestRevisionFileInput } from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { provideAtomRuntime, withEnvironmentRpcPermissions } from "../state/runtime.ts";
import type {
  WorkspaceRevisionInput,
  WorkspaceRevisionRead,
  WorkspaceSourceRead,
} from "./workspacePanel.ts";

const decodeRevisionInput = Schema.decodeUnknownSync(PullRequestRevisionFileInput, {
  onExcessProperty: "error",
});

/**
 * Reads a checkout file for a workspace panel's viewer on the client's own connection, with the
 * same permission checks as its file screen. Null when the file is missing, outside the checkout or
 * the read fails.
 */
export function createWorkspaceFileReader<R, E>(input: {
  readonly connectionAtomRuntime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  const read = async (
    target: { readonly environmentId: string; readonly cwd: string; readonly relativePath: string },
    includeSourceIdentity: boolean,
    signal: AbortSignal,
  ) => {
    const exit = await Effect.runPromiseExit(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry.run(
            EnvironmentId.make(target.environmentId),
            request(WS_METHODS.projectsReadFile, {
              cwd: target.cwd,
              relativePath: target.relativePath,
              ...(includeSourceIdentity ? { includeSourceIdentity: true } : {}),
            }),
          ),
        ),
        withEnvironmentRpcPermissions(input.connectionAtomRuntime, input.registry),
        provideAtomRuntime(input.registry, input.connectionAtomRuntime),
      ),
      { signal },
    );
    if (signal.aborted || Exit.isFailure(exit)) return null;
    const file = exit.value;
    return file.exists === false || file.relativePath !== target.relativePath ? null : file;
  };
  return {
    /** The file's text for a panel's viewer. */
    readFile: async (
      target: {
        readonly environmentId: string;
        readonly cwd: string;
        readonly relativePath: string;
      },
      signal: AbortSignal,
    ): Promise<{ readonly text: string; readonly truncated: boolean } | null> => {
      const file = await read(target, false, signal);
      return file === null ? null : { text: file.contents, truncated: file.truncated };
    },
    /**
     * The file with the identity its server reports, for opening a source. Only that report proves
     * which checkout served the bytes, so a read without it, or of part of the file, is refused.
     */
    /**
     * A reviewed pull request revision, for exactly the fields web sends. A revision can be fetched
     * from the code host, so it waits longer than a checkout read.
     */
    readRevision: async (
      environmentId: string,
      fields: WorkspaceRevisionInput,
      signal: AbortSignal,
    ): Promise<WorkspaceRevisionRead | null> => {
      let revisionInput: PullRequestRevisionFileInput;
      try {
        revisionInput = decodeRevisionInput(fields);
      } catch {
        return null;
      }
      const exit = await Effect.runPromiseExit(
        EnvironmentRegistry.EnvironmentRegistry.pipe(
          Effect.flatMap((registry) =>
            registry.run(
              EnvironmentId.make(environmentId),
              request(WS_METHODS.pullRequestsReadRevisionFile, revisionInput),
            ),
          ),
          Effect.timeout("30 seconds"),
          withEnvironmentRpcPermissions(input.connectionAtomRuntime, input.registry),
          provideAtomRuntime(input.registry, input.connectionAtomRuntime),
        ),
        { signal },
      );
      if (signal.aborted || Exit.isFailure(exit)) return null;
      const result = exit.value;
      return "text" in result ? { text: result.text, reviewed: result.reviewed } : null;
    },
    readSource: async (
      target: {
        readonly environmentId: string;
        readonly cwd: string;
        readonly relativePath: string;
      },
      signal: AbortSignal,
    ): Promise<WorkspaceSourceRead | null> => {
      const file = await read(target, true, signal);
      if (file === null || file.readOnly || file.truncated || !file.sourceIdentity) return null;
      return { text: file.contents, ...file.sourceIdentity };
    },
  };
}
