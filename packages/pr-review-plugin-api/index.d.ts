import type { ComponentType, ReactNode } from "react";

export interface PullRequestCodePosition {
  readonly side: "left" | "right";
  readonly line: number;
}

export interface PullRequestCodePathOptions {
  /** Which revision owns the path, independently of whether a line can be trusted. */
  readonly pathSide: "left" | "right";
}

/** Reads are already bound to the active environment and checkout. */
export type PullRequestRead = (
  input: unknown,
  signal: AbortSignal,
) => Promise<
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly code: string;
      /** Why the read failed, in the user's language. Older hosts omit it. */
      readonly message?: string;
    }
>;

export interface PullRequestFeatureContext {
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: string;
    /**
     * The thread the review is linked to, or null when it is linked to none. Hosts that predate
     * unlinked reviews always name a thread here.
     */
    readonly threadId: string | null;
  };
  /**
   * The reads this view may call. A review linked to a thread lists every installed plugin's thread
   * and project reads. A review linked to none lists only the project reads of the plugin that
   * contributed the view.
   */
  readonly operations: ReadonlyArray<{
    readonly pluginId: string;
    readonly releaseId: string;
    readonly hostApiVersion: string;
    readonly localId: string;
    readonly version: string;
    readonly scope: "project" | "thread";
    readonly access: "read";
    readonly read: PullRequestRead;
  }>;
}

export interface PullRequestCodeRevealResult {
  /** Accepted means the host scheduled the jump. Stale means the review changed or the request was superseded. */
  readonly status: "accepted" | "unavailable" | "invalid-line" | "stale" | "error";
}

export type PullRequestRevisionFile =
  | { readonly status: "ok"; readonly revision: string | null; readonly text: string }
  | { readonly status: "unavailable" | "inactive" | "invalid-path" | "failed" | "too-large" };

export interface PullRequestCodeViewProps {
  /** The exact left-side revision, only when the host knows the displayed comparison base. */
  readonly baseOid?: string | null | undefined;
  /**
   * The review's project, its linked thread when it has one, and the plugin reads open to this
   * view. Older hosts give it only for a review linked to a thread, and omit it on phones.
   */
  readonly featureContext?: PullRequestFeatureContext | undefined;
  /** Query the project index, using the linked checkout when available. */
  readonly queryProjectCode?: PullRequestRead | undefined;
  /** Read a loaded changed file. A null revision means the forge did not pin the returned bytes. */
  readonly readRevisionFile: (path: string) => Promise<PullRequestRevisionFile>;
  readonly environmentId: string;
  readonly url: string;
  /** The pull request's title. Older hosts omit it, so a view must work without it. */
  readonly title?: string | undefined;
  /**
   * The pull request's description: the author's markdown as the forge returns it, empty when they
   * wrote none. Older hosts omit it, and a phone omits one too long to send to the page, so a view
   * must work without it.
   */
  readonly description?: string | undefined;
  readonly headOid: string | null;
  readonly commitOid: string | null;
  /** Files visible in the loaded diff, after applying the reviewer's filters. */
  readonly files: ReadonlyArray<{
    readonly path: string;
    /** The displayed path belongs to the left revision for deleted files, otherwise the right. */
    readonly pathSide?: "left" | "right" | undefined;
    readonly changedRanges?:
      | ReadonlyArray<{
          readonly side: "left" | "right";
          readonly startLine: number;
          readonly endLine: number;
        }>
      | undefined;
    readonly additions: number;
    readonly deletions: number;
    readonly unresolvedThreads: number;
  }>;
  readonly hasMoreFiles: boolean;
  readonly reviewThreadsTruncated: boolean;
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
