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
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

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

const ask = (
  title: string,
  message: string,
  confirm: string,
  cancel: string,
  destructive = false,
) =>
  new Promise<boolean>((resolve) =>
    Alert.alert(
      title,
      message,
      [
        { text: cancel, style: "cancel", onPress: () => resolve(false) },
        {
          text: confirm,
          ...(destructive ? { style: "destructive" as const } : {}),
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );

/**
 * One checkout's actions, edited natively since they run commands: a new or changed command, or one
 * newly set to run by itself, waits for the user with the command shown, and saves only while access
 * holds and the saved actions are what the editor opened. Shortcuts and previews stay desktop's.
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
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const config = useAtomValue(configAtom);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const projects = useProjects();
  // The action being edited: undefined when none is open, null for a new one.
  const [editing, setEditing] = useState<
    { readonly id: string | null; readonly opened: ProjectScript | null } | undefined
  >();
  const [draft, setDraft] = useState<Draft>(draftOf(undefined));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  if (!config) return null;
  const canWrite = allowed && writable;
  const scripts = projectActions(config.settings, project);
  const environmentProjects = projects.filter((entry) => entry.environmentId === environmentId);
  const liveWritable = () =>
    appAtomRegistry.get(permission) && readEnvironmentScope(environmentId, AuthSettingsWriteScope);

  const open = (script: ProjectScript | null) => {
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
      environmentProjects,
      current: projectActions(live, project),
      id: editing.id,
      fields: { ...draft, name, command },
    });
    if (actionChangeNeedsConfirmation(editing.opened ?? undefined, plan.script)) {
      const yes = await ask(
        m(PROJECT_ACTIONS_COPY.confirm),
        plan.script.command,
        m(PROJECT_ACTIONS_COPY.save),
        m(PROJECT_ACTIONS_COPY.cancel),
      );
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
      environmentProjects,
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
    const yes = await ask(
      m(PROJECT_ACTIONS_COPY.confirmDelete),
      `${opened.name}\n${m(PROJECT_ACTIONS_COPY.undoNote)}`,
      m(PROJECT_ACTIONS_COPY.delete),
      m(PROJECT_ACTIONS_COPY.cancel),
      true,
    );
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
        otherProjects: environmentProjects,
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
      <SettingsSection
        title={m(PROJECT_ACTIONS_COPY.title)}
        footer={m(PROJECT_ACTIONS_COPY.shortcutDesktopOnly)}
        problem={problem}
      >
        {scripts.length === 0 ? <ListRowLayout label={m(PROJECT_ACTIONS_COPY.none)} /> : null}
        {scripts.map((script) => (
          <ListActionRow
            key={script.id}
            label={script.name}
            description={script.command}
            detail={m(PROJECT_SCRIPT_ICON_LABELS[script.icon])}
            disabled={!canWrite || saving}
            onPress={() => open(script)}
          />
        ))}
        <ListActionRow
          icon="plus"
          label={m(PROJECT_ACTIONS_COPY.add)}
          description={m(PROJECT_ACTIONS_COPY.addDetail)}
          disabled={!canWrite || saving}
          onPress={() => open(null)}
        />
      </SettingsSection>
      {editing ? (
        <SettingsSection title={editing.opened?.name ?? m(PROJECT_ACTIONS_COPY.add)}>
          <ListInputRow
            label={m(PROJECT_ACTIONS_COPY.name)}
            value={draft.name}
            disabled={saving}
            onChangeText={(name) => setDraft({ ...draft, name })}
          />
          <ListInputRow
            label={m(PROJECT_ACTIONS_COPY.command)}
            keyboard="verbatim"
            multiline
            value={draft.command}
            disabled={saving}
            onChangeText={(command) => setDraft({ ...draft, command })}
          />
          <SettingsSelectRow
            label={m(PROJECT_ACTIONS_COPY.icon)}
            value={m(PROJECT_SCRIPT_ICON_LABELS[draft.icon])}
            actions={PROJECT_SCRIPT_ICONS.map((icon) => ({
              id: icon,
              title: m(PROJECT_SCRIPT_ICON_LABELS[icon]),
            }))}
            onSelect={(icon) => {
              const chosen = PROJECT_SCRIPT_ICONS.find((entry) => entry === icon);
              if (chosen) setDraft({ ...draft, icon: chosen });
            }}
          />
          <SettingsSwitchRow
            label={m(PROJECT_ACTIONS_COPY.setup)}
            value={draft.runOnWorktreeCreate}
            disabled={saving}
            onValueChange={(runOnWorktreeCreate) => setDraft({ ...draft, runOnWorktreeCreate })}
          />
          {draft.runOnWorktreeCreate ? (
            <SettingsSwitchRow
              label={m(PROJECT_ACTIONS_COPY.waitForSetup)}
              value={draft.waitForSetup}
              disabled={saving}
              onValueChange={(waitForSetup) => setDraft({ ...draft, waitForSetup })}
            />
          ) : null}
          <SettingsSwitchRow
            label={m(PROJECT_ACTIONS_COPY.settle)}
            value={draft.runOnSettle}
            disabled={saving}
            onValueChange={(runOnSettle) => setDraft({ ...draft, runOnSettle })}
          />
          <SettingsSwitchRow
            label={m(PROJECT_ACTIONS_COPY.stopOnSettle)}
            value={draft.stopOnSettle}
            disabled={saving}
            onValueChange={(stopOnSettle) => setDraft({ ...draft, stopOnSettle })}
          />
          <ListActionRow
            label={m(PROJECT_ACTIONS_COPY.save)}
            loading={saving}
            disabled={!canWrite}
            onPress={() => void save()}
          />
          <ListActionRow
            label={m(PROJECT_ACTIONS_COPY.cancel)}
            disabled={saving}
            onPress={() => setEditing(undefined)}
          />
          {editing.opened ? (
            <ListActionRow
              tone="danger"
              label={m(PROJECT_ACTIONS_COPY.delete)}
              disabled={!canWrite || saving}
              onPress={() => void remove()}
            />
          ) : null}
        </SettingsSection>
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
