import { useAtomValue } from "@effect/atom-react";
import {
  actionIdRetainedElsewhere,
  PROJECT_ACTIONS_COPY,
  PROJECT_SCRIPT_ICON_LABELS,
  PROJECT_SCRIPT_ICONS,
  planActionSave,
  projectActions,
  projectActionsPatch,
} from "@t3tools/client-runtime/project-actions";
import {
  actionChangeNeedsConfirmation,
  mayWriteActionChange,
} from "@t3tools/client-runtime/project-actions-rules";
import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "@t3tools/client-runtime/project-script-keybindings";
import { commandForProjectScript } from "@t3tools/client-runtime/project-scripts";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ProjectScript, ProjectScriptIcon } from "@t3tools/contracts/project";
import { Fragment, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { FieldRow, ToggleRow } from "./controls.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

interface Draft {
  readonly name: string;
  readonly command: string;
  readonly icon: ProjectScriptIcon;
  readonly runOnWorktreeCreate: boolean;
  readonly waitForSetup: boolean;
  readonly runOnSettle: boolean;
  readonly stopOnSettle: boolean;
}

const draftOf = (script: ProjectScript | undefined): Draft => ({
  name: script?.name ?? "",
  command: script?.command ?? "",
  icon: script?.icon ?? "play",
  runOnWorktreeCreate: script?.runOnWorktreeCreate ?? false,
  waitForSetup: script?.runOnWorktreeCreate === true && script.async === false,
  runOnSettle: script?.runOnSettle === true,
  stopOnSettle: script?.stopOnSettle === true,
});

/**
 * apps/mobile's ProjectActions: one checkout's actions, edited with native controls. New or changed
 * command text, or an action newly set to run by itself, waits for the user with the command shown;
 * the save happens only while access holds and the saved actions are what the editor opened.
 */
export function ProjectActions(props: { readonly project: EnvironmentProject | null }) {
  if (props.project === null || props.project.isScratch) return null;
  return (
    <ProjectActionsForm
      key={`${props.project.environmentId}:${props.project.id}`}
      project={props.project}
    />
  );
}

function ProjectActionsForm(props: { readonly project: EnvironmentProject }) {
  const { project } = props;
  const environmentId = project.environmentId;
  const m = useMessages();
  const theme = useTheme();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const config = useAtomValue(configAtom);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  // The action being edited: undefined when none is open, null for a new one.
  const [editing, setEditing] = useState<
    { readonly id: string | null; readonly opened: ProjectScript | null } | undefined
  >();
  const [draft, setDraft] = useState<Draft>(draftOf(undefined));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  // Nitro text fields are uncontrolled: a new generation gives them the opened action's text.
  const [generation, setGeneration] = useState(0);
  if (!config) return null;
  const canWrite = allowed && writable;
  const scripts = projectActions(config.settings, project);
  const siblings = projects.filter((entry) => entry.environmentId === environmentId);
  const liveWritable = () =>
    appAtomRegistry.get(permission) && readEnvironmentScope(environmentId, AuthSettingsWriteScope);

  const open = (script: ProjectScript | null) => {
    setGeneration((value) => value + 1);
    setEditing({ id: script?.id ?? null, opened: script });
    setDraft(draftOf(script ?? undefined));
    setProblem(undefined);
  };

  const write = async (next: readonly ProjectScript[]) => {
    const live = appAtomRegistry.get(configAtom)?.settings;
    if (!live) return false;
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch: projectActionsPatch(live, project.id, next) },
    });
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    setProblem(error instanceof Error ? error.message : m(PROJECT_ACTIONS_COPY.saveFailed));
    return false;
  };

  const save = async () => {
    if (!editing || saving) return;
    const name = draft.name.trim();
    const command = draft.command.trim();
    if (name === "") return setProblem(m(PROJECT_ACTIONS_COPY.nameRequired));
    if (command === "") return setProblem(m(PROJECT_ACTIONS_COPY.commandRequired));
    const live = appAtomRegistry.get(configAtom)?.settings;
    if (!live || !liveWritable()) return;
    const plan = planActionSave({
      settings: live,
      environmentProjects: siblings,
      current: projectActions(live, project),
      id: editing.id,
      fields: { ...draft, name, command },
    });
    if (actionChangeNeedsConfirmation(editing.opened ?? undefined, plan.script)) {
      const yes = await confirmAlert({
        title: m(PROJECT_ACTIONS_COPY.confirm),
        message: plan.script.command,
        confirmTitle: m(PROJECT_ACTIONS_COPY.save),
      });
      if (!yes) return;
    }
    // Access and the saved actions are read again after the question.
    const now = appAtomRegistry.get(configAtom)?.settings;
    if (
      !now ||
      !mayWriteActionChange({
        canWrite: liveWritable(),
        opened: editing.opened,
        id: plan.id,
        current: projectActions(now, project),
      })
    ) {
      setProblem(m(PROJECT_ACTIONS_COPY.changedElsewhere));
      return;
    }
    setSaving(true);
    const replanned = planActionSave({
      settings: now,
      environmentProjects: siblings,
      current: projectActions(now, project),
      id: editing.id === null ? null : plan.id,
      fields: { ...draft, name, command },
    });
    const saved = await write(replanned.next);
    setSaving(false);
    if (saved) setEditing(undefined);
  };

  const remove = async () => {
    if (!editing?.opened || saving) return;
    const opened = editing.opened;
    const yes = await confirmAlert({
      title: m(PROJECT_ACTIONS_COPY.confirmDelete),
      message: `${opened.name}\n${m(PROJECT_ACTIONS_COPY.undoNote)}`,
      confirmTitle: m(PROJECT_ACTIONS_COPY.delete),
      destructive: true,
    });
    const now = appAtomRegistry.get(configAtom);
    if (
      !yes ||
      !now ||
      !mayWriteActionChange({
        canWrite: liveWritable(),
        opened,
        id: opened.id,
        current: projectActions(now.settings, project),
      })
    )
      return;
    setSaving(true);
    const removed = await write(
      projectActions(now.settings, project).filter((script) => script.id !== opened.id),
    );
    // As on web, the action's shortcut goes too, unless the id names an action elsewhere.
    const commandName = commandForProjectScript(opened.id);
    const value = keybindingValueForCommand(now.keybindings, commandName);
    if (
      removed &&
      value !== null &&
      !actionIdRetainedElsewhere({
        settings: now.settings,
        projectId: project.id,
        id: opened.id,
        otherProjects: siblings,
      })
    ) {
      const rule = decodeProjectScriptKeybindingRule({ keybinding: value, command: commandName });
      if (rule)
        await runAtomCommand(appAtomRegistry, serverEnvironment.removeKeybinding, {
          environmentId,
          input: rule,
        });
    }
    setSaving(false);
    if (removed) setEditing(undefined);
  };

  return (
    <SettingsSectionViews
      sectionId="project-actions"
      environmentId={environmentId}
      projectId={project.id}
    >
      <GroupedSection
        key="project-actions"
        title={m(PROJECT_ACTIONS_COPY.title)}
        footer={m(PROJECT_ACTIONS_COPY.shortcutDesktopOnly)}
        problem={problem}
      >
        {scripts.length === 0 ? (
          <GroupedRow key="none" title={m(PROJECT_ACTIONS_COPY.none)} />
        ) : null}
        {scripts.map((script) => (
          <GroupedRow
            key={script.id}
            title={script.name}
            subtitle={script.command}
            detail={m(PROJECT_SCRIPT_ICON_LABELS[script.icon])}
            chevron
            disabled={!canWrite || saving}
            onPress={() => open(script)}
          />
        ))}
        <GroupedRow
          key="add"
          icon="plus"
          title={m(PROJECT_ACTIONS_COPY.add)}
          subtitle={m(PROJECT_ACTIONS_COPY.addDetail)}
          tint={theme.primary}
          disabled={!canWrite || saving}
          onPress={() => open(null)}
        />
      </GroupedSection>
      {editing ? (
        <GroupedSection
          key="project-action-editor"
          title={editing.opened?.name ?? m(PROJECT_ACTIONS_COPY.add)}
        >
          <Fragment key={generation}>
            <FieldRow
              label={m(PROJECT_ACTIONS_COPY.name)}
              defaultValue={draft.name}
              disabled={saving}
              onChange={(name) => setDraft((current) => ({ ...current, name }))}
            />
            <FieldRow
              label={m(PROJECT_ACTIONS_COPY.command)}
              verbatim
              multiline
              defaultValue={draft.command}
              disabled={saving}
              onChange={(command) => setDraft((current) => ({ ...current, command }))}
            />
          </Fragment>
          <SelectRow
            label={m(PROJECT_ACTIONS_COPY.icon)}
            selected={draft.icon}
            disabled={saving}
            options={PROJECT_SCRIPT_ICONS.map((icon) => ({
              value: icon,
              label: m(PROJECT_SCRIPT_ICON_LABELS[icon]),
            }))}
            onSelect={(icon) => {
              const chosen = PROJECT_SCRIPT_ICONS.find((entry) => entry === icon);
              if (chosen) setDraft({ ...draft, icon: chosen });
            }}
          />
          <ToggleRow
            title={m(PROJECT_ACTIONS_COPY.setup)}
            value={draft.runOnWorktreeCreate}
            disabled={saving}
            onChange={(runOnWorktreeCreate) => setDraft({ ...draft, runOnWorktreeCreate })}
          />
          {draft.runOnWorktreeCreate ? (
            <ToggleRow
              title={m(PROJECT_ACTIONS_COPY.waitForSetup)}
              value={draft.waitForSetup}
              disabled={saving}
              onChange={(waitForSetup) => setDraft({ ...draft, waitForSetup })}
            />
          ) : null}
          <ToggleRow
            title={m(PROJECT_ACTIONS_COPY.settle)}
            value={draft.runOnSettle}
            disabled={saving}
            onChange={(runOnSettle) => setDraft({ ...draft, runOnSettle })}
          />
          <ToggleRow
            title={m(PROJECT_ACTIONS_COPY.stopOnSettle)}
            value={draft.stopOnSettle}
            disabled={saving}
            onChange={(stopOnSettle) => setDraft({ ...draft, stopOnSettle })}
          />
          <GroupedRow
            key="save"
            title={m(PROJECT_ACTIONS_COPY.save)}
            tint={theme.primary}
            disabled={!canWrite || saving}
            onPress={() => void save()}
          />
          <GroupedRow
            key="cancel"
            title={m(PROJECT_ACTIONS_COPY.cancel)}
            disabled={saving}
            onPress={() => setEditing(undefined)}
          />
          {editing.opened ? (
            <GroupedRow
              key="delete"
              title={m(PROJECT_ACTIONS_COPY.delete)}
              tint={theme.danger}
              disabled={!canWrite || saving}
              onPress={() => void remove()}
            />
          ) : null}
        </GroupedSection>
      ) : null}
    </SettingsSectionViews>
  );
}

/** The project whose actions a project's settings edit: the checkout the screen chose. */
export const projectForActions = (
  members: ReadonlyArray<EnvironmentProject>,
  environmentId: string | null,
  projectId: string | null,
) =>
  members.find((member) => member.environmentId === environmentId && member.id === projectId) ??
  null;
