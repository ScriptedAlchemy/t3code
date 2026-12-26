import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import { useProject } from "~/state/entities";
import { textDirection } from "~/textDirection";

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
  name === null ? title : `${title} · ${name}`;

/** The same title on screen. Each part is cut off on its own, so neither can hide the other. */
export function TitleWithProject(props: {
  readonly title: string;
  readonly project: string | null;
  /** Puts the project on a second line, which leaves the whole width to the title. */
  readonly stacked?: boolean;
}) {
  const { title, project, stacked } = props;
  const name = (
    <bdi className="block min-w-0 truncate" dir={textDirection(title)}>
      {title}
    </bdi>
  );
  if (project === null) return name;
  return (
    <span className={stacked ? "block" : "flex min-w-0"}>
      {name}
      <span className={stacked ? "flex text-sm" : "flex max-w-1/2 shrink-0"}>
        <span className={stacked ? "sr-only" : "shrink-0 whitespace-pre"}> · </span>
        <bdi className="min-w-0 truncate" dir={textDirection(project)}>
          {project}
        </bdi>
      </span>
    </span>
  );
}
