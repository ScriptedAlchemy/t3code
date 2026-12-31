import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript, ProjectScriptIcon } from "@t3tools/contracts/project";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { projectOverridesPatch } from "@t3tools/shared/projectSettings";
import { msg } from "gt-i18n";

import {
  buildProjectScript,
  nextProjectScriptId,
  projectScriptIdsInEnvironment,
  releaseClaimedRoles,
  type ProjectScriptInput,
} from "./projectScripts.ts";

export const PROJECT_SCRIPT_ICONS: ReadonlyArray<ProjectScriptIcon> = [
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
];

/** What both native clients say about a project's actions, in web's words. */
export const PROJECT_ACTIONS_COPY = {
  title: msg("Actions"),
  none: msg("No actions configured."),
  add: msg("Add Action"),
  addDetail: msg("Runs in this checkout or its worktree, with an optional shortcut."),
  nameRequired: msg("Name is required."),
  commandRequired: msg("Command is required."),
  undoNote: msg("This action cannot be undone."),
  name: msg("Name"),
  command: msg("Command"),
  icon: msg("Icon"),
  setup: msg("Run automatically on worktree creation"),
  waitForSetup: msg("Wait for it to finish before the agent starts"),
  settle: msg("Run in the thread's worktree when the thread settles"),
  stopOnSettle: msg("Stop this action when the thread settles"),
  save: msg("Save"),
  cancel: msg("Cancel"),
  delete: msg("Delete action"),
  saveFailed: msg("Failed to save project actions"),
  changedElsewhere: msg(
    "These actions changed on another device. Open the action again to edit what is saved now.",
  ),
  confirm: msg("Save this action?"),
  confirmDelete: msg("Delete this action?"),
  previewDesktopOnly: msg("preview · desktop only"),
  shortcutDesktopOnly: msg("Shortcuts and previews are set on desktop."),
} as const;

export const PROJECT_SCRIPT_ICON_LABELS: Record<ProjectScriptIcon, string> = {
  play: msg("Play"),
  test: msg("Test"),
  lint: msg("Lint"),
  configure: msg("Configure"),
  build: msg("Build"),
  debug: msg("Debug"),
};

/** A project's actions as its checkout resolves them on one environment. */
export const projectActions = (
  settings: ServerSettings,
  project: { readonly id: ProjectId; readonly scripts: readonly ProjectScript[] },
) => resolveProjectScripts(settings, project);

/** The settings patch that saves `next` as a project's own actions. */
export function projectActionsPatch(
  settings: ServerSettings,
  projectId: ProjectId,
  next: readonly ProjectScript[],
) {
  return projectOverridesPatch(
    {
      [projectId]: { ...settings.projectSettingsOverrides[projectId], defaultProjectScripts: next },
    },
    ["defaultProjectScripts"],
  );
}

/**
 * The project's actions after saving `input` as the action `id` (null for a new one), as web's
 * editor saves them: the action that claims setup or settle releases it from the others. A native
 * editor keeps the action's shortcut and preview, which are set on desktop.
 */
export function planActionSave(input: {
  readonly settings: ServerSettings;
  readonly environmentProjects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly scripts: readonly ProjectScript[];
  }>;
  readonly current: readonly ProjectScript[];
  readonly id: string | null;
  readonly fields: Omit<ProjectScriptInput, "previewUrl" | "autoOpenPreview">;
}) {
  const opened = input.id === null ? undefined : input.current.find((s) => s.id === input.id);
  const id =
    input.id ??
    nextProjectScriptId(input.fields.name, [
      ...projectScriptIdsInEnvironment(input.settings, input.environmentProjects),
      ...input.current.map((script) => script.id),
    ]);
  const full: ProjectScriptInput = {
    ...input.fields,
    previewUrl: opened?.previewUrl ?? null,
    autoOpenPreview: opened?.autoOpenPreview ?? false,
  };
  const script = buildProjectScript(id, full);
  const next = input.current.map((entry) =>
    entry.id === id ? script : releaseClaimedRoles(entry, full),
  );
  return {
    id,
    script,
    next: opened === undefined ? [...next, script] : next,
  };
}

/**
 * Whether a deleted action's id still names an action elsewhere on the environment: in its default
 * actions, another project's own list, or another project's resolved actions. Its shortcut stays then.
 */
export function actionIdRetainedElsewhere(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly id: string;
  readonly otherProjects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly scripts: readonly ProjectScript[];
  }>;
}): boolean {
  const { settings, projectId, id } = input;
  return (
    settings.defaultProjectScripts.some((script) => script.id === id) ||
    Object.entries(settings.projectSettingsOverrides).some(
      ([other, entry]) =>
        other !== projectId && entry.defaultProjectScripts?.some((script) => script.id === id),
    ) ||
    input.otherProjects.some(
      (other) =>
        other.id !== projectId &&
        resolveProjectScripts(settings, other).some((script) => script.id === id),
    )
  );
}
