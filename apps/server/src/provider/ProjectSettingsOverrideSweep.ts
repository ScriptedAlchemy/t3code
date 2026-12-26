import { ProjectSettingsOverrides } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";

/** Everything a deleted project's overrides lose; its worktrees still follow its cleanup policy. */
export const deletedProjectOverrideKeys = (
  Object.keys(ProjectSettingsOverrides.fields) as Array<keyof ProjectSettingsOverrides>
).filter((key) => key !== "worktreeCleanup");

export const sweep = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const settings = yield* serverSettings.getSettings;
  const projects = yield* projectStore.list({ includeDeleted: true });
  const projectsById = new Map<string, ProjectStore.ProjectRow>(
    projects.map((project) => [project.projectId, project]),
  );

  const stale = Object.entries(settings.projectSettingsOverrides).flatMap(([projectId, entry]) => {
    const project = projectsById.get(projectId);
    if (project === undefined) return [{ projectId, deleted: false }];
    return project.deletedAt !== null &&
      deletedProjectOverrideKeys.some((key) => Object.hasOwn(entry, key))
      ? [{ projectId, deleted: true }]
      : [];
  });
  if (stale.length === 0) return;

  yield* serverSettings.updateSettings({
    projectSettingsOverrides: Object.fromEntries(stale.map(({ projectId }) => [projectId, null])),
    projectSettingsOverrideKeys: Object.fromEntries(
      stale.flatMap(({ projectId, deleted }) =>
        deleted ? [[projectId, deletedProjectOverrideKeys]] : [],
      ),
    ),
  });
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
