import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { useProject } from "~/state/entities";

/** The project's name when a thread or file is shown outside it, where nothing else says so. */
export function useOtherProjectName(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null | undefined,
  shownIn: ProjectId | null | undefined,
): string | null {
  const other = environmentId && projectId && shownIn && projectId !== shownIn;
  return useProject(other ? { environmentId, projectId } : null)?.title ?? null;
}

export const withProjectName = (name: string | null, title: string) =>
  name === null ? title : `${name} · ${title}`;
