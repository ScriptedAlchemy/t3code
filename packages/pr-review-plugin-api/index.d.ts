import type { ComponentType, ReactNode } from "react";

interface PullRequestCheck {
  readonly name: string;
  readonly status:
    | "pending"
    | "action-required"
    | "success"
    | "failure"
    | "skipped"
    | "neutral"
    | "cancelled";
  readonly description: string | null;
  readonly url: string | null;
  readonly required?: boolean | undefined;
  readonly placeholder?: boolean | undefined;
}

export interface PullRequestCodePosition {
  readonly side: "left" | "right";
  readonly line: number;
}

export interface PullRequestCodePathOptions {
  /** Which revision owns the path, independently of whether a line can be trusted. */
  readonly pathSide: "left" | "right";
}

export interface PullRequestFeatureContext {
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
  };
  readonly operations: ReadonlyArray<{
    readonly pluginId: string;
    readonly releaseId: string;
    readonly hostApiVersion: "1";
    readonly localId: string;
    readonly version: string;
    readonly scope: "project" | "thread";
    readonly access: "read";
  }>;
}

export interface PullRequestCodeRevealResult {
  /** Accepted means the host scheduled the jump. Stale means the review changed or the request was superseded. */
  readonly status: "accepted" | "unavailable" | "invalid-line" | "stale" | "error";
}

export type PullRequestRevisionFile =
  | { readonly status: "ok"; readonly revision: string; readonly text: string }
  | { readonly status: "unavailable" | "inactive" | "invalid-path" | "failed" | "too-large" };

export interface PullRequestCodeViewProps {
  /** Prepare a user-reviewed request in the active environment’s composer; never auto-send. */
  readonly prepareAgentRequest?: ((prompt: string) => void) | undefined;
  readonly baseBranch?: string | undefined;
  /** The exact left-side revision, only when the host knows the displayed comparison base. */
  readonly baseOid?: string | null | undefined;
  /** Available only for a review linked to a thread owned by this environment and project. */
  readonly featureContext?: PullRequestFeatureContext | undefined;
  /** Read a changed text file from the selected revision through the active environment. */
  readonly readRevisionFile: (path: string) => Promise<PullRequestRevisionFile>;
  readonly environmentId: string;
  readonly url: string;
  readonly headOid: string | null;
  readonly commitOid: string | null;
  /** Pull request checks, even when viewing one commit. Null while the host's report is stale. */
  readonly headChecks: ReadonlyArray<PullRequestCheck> | null;
  readonly locale: string;
  /** Files visible in the loaded diff, after applying the reviewer's filters. */
  readonly files: ReadonlyArray<{
    readonly path: string;
    /** The displayed path belongs to the left revision for deleted files, otherwise the right. */
    readonly pathSide?: "left" | "right" | undefined;
    readonly previousPath?: string | null | undefined;
    readonly changedRanges?:
      | ReadonlyArray<{
          readonly side: "left" | "right";
          readonly startLine: number;
          readonly endLine: number;
        }>
      | undefined;
    readonly additions: number;
    readonly deletions: number;
    readonly viewed: boolean | null;
    readonly unresolvedThreads: number;
  }>;
  readonly hasMoreFiles: boolean;
  readonly reviewThreadsTruncated: boolean;
  readonly onRevealFile: (
    path: string,
    position?: PullRequestCodePosition,
    options?: PullRequestCodePathOptions,
  ) => void;
  /** Reveal a file or hunk line, loading further pages and showing a filtered target as needed. */
  readonly revealLocation: (
    path: string,
    position?: PullRequestCodePosition,
    options?: PullRequestCodePathOptions,
  ) => Promise<PullRequestCodeRevealResult>;
  /** The live host diff, including comments, file navigation, and pagination. */
  readonly children?: ReactNode;
}

export interface PullRequestCodeViewPlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: "1";
  readonly target: "web";
  readonly contributions: ReadonlyArray<{
    readonly localId: string;
    readonly kind: "pull-request.code-view";
    readonly Component: ComponentType<PullRequestCodeViewProps>;
  }>;
  readonly activate?: (onCleanup: (cleanup: () => void) => void) => void;
}
