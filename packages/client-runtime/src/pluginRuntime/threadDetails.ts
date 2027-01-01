import { projectScriptCwd } from "@t3tools/shared/projectScripts";

import type { FeatureBridgeContext } from "./featureBridge.ts";
import type { ThreadDetailsViewData, ViewMount } from "./protocol.ts";
import type { ViewPreferenceSnapshot } from "./viewPreferences.ts";

/** The parity kinds a thread's details screen places, as each app's runtime routes name them. */
export const THREAD_DETAILS_KINDS = [
  "view.contribution:thread.details",
  "view.decorator:thread.details",
  "view.replacement:thread.details",
] as const;

/**
 * What the `thread.details` view receives, as web's thread details card builds it: the project's
 * name, and the thread's worktree or else the project's checkout.
 */
export function threadDetailsViewData(input: {
  readonly project: { readonly title: string; readonly workspaceRoot: string } | null;
  readonly worktreePath: string | null;
}): ThreadDetailsViewData {
  return {
    projectName: input.project?.title ?? null,
    workingDirectory: input.project
      ? projectScriptCwd({
          project: { cwd: input.project.workspaceRoot },
          worktreePath: input.worktreePath,
        })
      : input.worktreePath,
  };
}

/** Whose plugin views a details screen shows, and which scope their reads may use. */
export type ThreadDetailsOwner = FeatureBridgeContext["owner"];

/**
 * The owner of a details screen's views, as web's thread details card decides it. A server thread
 * owns its views while it is readable and neither archived nor deleted. A draft has no server
 * thread yet, so its project owns them and no read gets a thread grant. Null shows no views.
 */
export function threadDetailsOwner(
  input:
    | {
        readonly kind: "thread";
        readonly environmentId: string;
        readonly threadId: string;
        readonly thread: {
          readonly projectId: string;
          readonly archivedAt: string | null;
          readonly deletedAt: string | null;
        } | null;
        readonly canRead: boolean;
      }
    | { readonly kind: "draft"; readonly environmentId: string; readonly projectId: string },
): ThreadDetailsOwner | null {
  if (input.kind === "draft")
    return { environmentId: input.environmentId, projectId: input.projectId, threadId: null };
  const { thread } = input;
  if (!input.canRead || thread === null || thread.archivedAt !== null || thread.deletedAt !== null)
    return null;
  return {
    environmentId: input.environmentId,
    projectId: thread.projectId,
    threadId: input.threadId,
  };
}

/** The runtime mount of a details screen's views in its owner's scope, admitting only `admitted`. */
export function threadDetailsMount(input: {
  readonly owner: ThreadDetailsOwner;
  readonly data: ThreadDetailsViewData;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  readonly feature?: FeatureBridgeContext | null | undefined;
  /** The admitted plugins' saved view choices, when the client keeps them. */
  readonly preferences?: ViewPreferenceSnapshot | undefined;
}): ViewMount {
  return {
    surface: "view",
    view: "thread.details",
    scope: { ...input.owner },
    data: input.data,
    admitted: input.admitted,
    ...(input.feature ? { feature: input.feature } : {}),
    ...(input.preferences ? { preferences: input.preferences } : {}),
  };
}
