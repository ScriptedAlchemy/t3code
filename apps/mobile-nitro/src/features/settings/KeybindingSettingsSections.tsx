import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildKeybindingRows,
  commandLabel,
  formatShortcutLabel,
  groupKeybindingRows,
  KEYBINDING_SOURCE_LABELS,
  keybindingConflictLabels,
  keybindingRowActions,
  keybindingRowSaveInput,
  keybindingRowTarget,
  keybindingSaveInput,
  keybindingWhenForNewKey,
  parseWhenExpressionDraft,
  resetKeybindingInput,
  unassignKeybindingInput,
  type KeybindingRow,
} from "@t3tools/client-runtime/keybinding-settings";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerUpsertKeybindingInput } from "@t3tools/contracts/server";
import { mergeWithDefaultKeybindings, parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note } from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

// The shortcuts are the desktop and web app's; a phone shows them as its own keyboard names them.
const USE_META_FOR_MOD = Platform.OS === "ios";

/**
 * apps/mobile's keybinding sections: web's Keybindings page, one section per group, read from the
 * first selected machine and saved to every selected one, with each group's plugin views.
 */
export function KeybindingSettingsSections(props: { readonly environmentId: string | null }) {
  const m = useMessages();
  const { selectedTargets, selectedProjectKey } = useSettingsScopeFilter();
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const reference = selectedTargets[0] ?? null;
  // Keybindings belong to a machine, never a project, and a save goes to every selected one.
  const canWrite =
    selectedProjectKey === null &&
    selectedTargets.length > 0 &&
    selectedTargets.every((target) =>
      readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
    );
  if (reference === null) return null;
  const rows = buildKeybindingRows(
    mergeWithDefaultKeybindings(reference.serverConfig.keybindings),
    { useMetaForMod: USE_META_FOR_MOD, resolve: m },
  );

  const run = async (
    title: string,
    call: (environmentId: EnvironmentId) => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (!canWrite || saving) return false;
    setSaving(true);
    const results = await Promise.all(selectedTargets.map((target) => call(target.environmentId)));
    setSaving(false);
    const failed = results.find((result) => result._tag === "Failure");
    if (failed === undefined) return true;
    if (!isAtomCommandInterrupted(failed))
      void showAlert(title, errorDisplayMessage(squashAtomCommandFailure(failed), m) ?? "");
    return false;
  };
  const save = (input: ServerUpsertKeybindingInput) =>
    run(m(msg("Unable to save keybinding")), (environmentId) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.upsertKeybinding,
        { environmentId, input: keybindingSaveInput(input) },
        { reportFailure: false },
      ),
    );
  const removeRow = (row: KeybindingRow) =>
    run(m(msg("Unable to remove keybinding")), (environmentId) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.removeKeybinding,
        { environmentId, input: keybindingRowTarget(row) },
        { reportFailure: false },
      ),
    );
  const done = (saved: boolean) => {
    if (saved) setEditing(null);
  };

  return groupKeybindingRows(rows).map((group) => (
    <SettingsSectionViews
      key={group.id}
      sectionId={`keybindings-${group.id}`}
      environmentId={props.environmentId}
    >
      <GroupedSection title={m(group.title)}>
        {group.rows.map((row) =>
          editing === row.id ? (
            <KeybindingRowEditor
              key={row.id}
              row={row}
              rows={rows}
              disabled={!canWrite || saving}
              onClose={() => setEditing(null)}
              onSave={(input) => void save(input).then(done)}
              onReset={() => {
                const input = resetKeybindingInput(row);
                if (input) void save(input).then(done);
              }}
              onUnassign={() => {
                const input = unassignKeybindingInput(row);
                if (input) void save(input).then(done);
              }}
              onRemove={() => void removeRow(row).then(done)}
            />
          ) : (
            <GroupedRow
              key={row.id}
              title={commandLabel(row.command, m)}
              detail={
                row.isUnassigned || row.binding === null
                  ? m(msg({ context: "keyboard shortcut with no key assigned" })`Unassigned`)
                  : formatShortcutLabel(row.binding.shortcut, USE_META_FOR_MOD)
              }
              subtitle={
                [
                  row.source === "Default" ? null : m(KEYBINDING_SOURCE_LABELS[row.source]),
                  row.isUnassigned || row.when.length === 0 ? null : row.when,
                  row.conflicts.length > 0
                    ? m(msg`Also used by ${{ commands: row.conflicts.join(", ") }}`)
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
              disabled={!canWrite}
              onPress={() => setEditing(row.id)}
            />
          ),
        )}
      </GroupedSection>
    </SettingsSectionViews>
  ));
}

function KeybindingRowEditor(props: {
  readonly row: KeybindingRow;
  readonly rows: ReadonlyArray<KeybindingRow>;
  readonly disabled: boolean;
  readonly onClose: () => void;
  readonly onSave: (input: ServerUpsertKeybindingInput) => void;
  readonly onReset: () => void;
  readonly onUnassign: () => void;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const { row } = props;
  const [key, setKey] = useState(row.isUnassigned ? "" : row.key);
  const [when, setWhen] = useState(row.when);
  const keyValid = parseKeybindingShortcut(key.trim()) !== null;
  const parsedWhen = parseWhenExpressionDraft(when, m);
  const conflicts = keyValid
    ? keybindingConflictLabels(
        props.rows,
        { rowId: row.id, key: key.trim(), when: when.trim() },
        USE_META_FOR_MOD,
        m,
      )
    : [];
  const dirty = key.trim() !== row.key || when.trim() !== row.when;
  const canSave = !props.disabled && dirty && keyValid && parsedWhen.ok;
  const actions = keybindingRowActions(row);
  const draft = { key: key.trim(), when: keybindingWhenForNewKey(row, when).trim() };
  return (
    <>
      <GroupedRow title={commandLabel(row.command, m)} />
      <FieldRow
        label={m(msg("Shortcut"))}
        defaultValue={key}
        placeholder="mod+shift+k"
        verbatim
        autoFocus
        disabled={props.disabled}
        onChange={setKey}
      />
      <FieldRow
        label={m(msg("When"))}
        defaultValue={when}
        placeholder={m(msg("Always"))}
        verbatim
        disabled={props.disabled}
        onChange={setWhen}
      />
      {key.trim().length > 0 && !keyValid ? (
        <Note tone="danger">
          {m(msg("Use modifiers and a key joined by +, such as mod+shift+k."))}
        </Note>
      ) : !parsedWhen.ok ? (
        <Note tone="danger">{parsedWhen.message}</Note>
      ) : conflicts.length > 0 ? (
        <Note tone="warning">{m(msg`Also used by ${{ commands: conflicts.join(", ") }}`)}</Note>
      ) : (
        <Note>{m(msg("mod is ⌘ on a Mac and Ctrl elsewhere."))}</Note>
      )}
      <ActionRow
        icon="checkmark"
        title={m(msg("Save"))}
        busy={props.disabled && canSave}
        disabled={!canSave}
        onPress={() => props.onSave(keybindingRowSaveInput(row, draft))}
      />
      {row.binding !== null && !row.isUnassigned ? (
        <ActionRow
          icon="plus"
          title={m(msg("Add as another shortcut"))}
          disabled={!canSave || key.trim() === row.key}
          onPress={() => props.onSave(keybindingRowSaveInput(row, draft, true))}
        />
      ) : null}
      {actions.canReset ? (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset to default"))}
          disabled={props.disabled}
          onPress={props.onReset}
        />
      ) : null}
      {actions.canUnassign ? (
        <ActionRow
          icon="minus.circle"
          title={m(msg({ context: "verb, removes the key from a keyboard shortcut" })`Unassign`)}
          destructive
          disabled={props.disabled}
          onPress={props.onUnassign}
        />
      ) : null}
      {actions.canRemove ? (
        <ActionRow
          icon="trash"
          title={m(msg({ context: "verb, removes a keybinding" })`Remove`)}
          destructive
          disabled={props.disabled}
          onPress={props.onRemove}
        />
      ) : null}
      <ActionRow icon="xmark" title={m(msg("Cancel"))} onPress={props.onClose} />
    </>
  );
}
