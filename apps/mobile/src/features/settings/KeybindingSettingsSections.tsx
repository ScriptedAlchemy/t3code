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
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerUpsertKeybindingInput } from "@t3tools/contracts/server";
import { mergeWithDefaultKeybindings, parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { useEnvironmentsWithScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

// The shortcuts are the desktop and web app's; a phone shows them as its own keyboard names them.
const USE_META_FOR_MOD = Platform.OS === "ios";

/**
 * Web's Keybindings page, one section per group: the first selected machine's rules, saved to every
 * selected machine as web saves them, with each group's plugin views under `keybindings-<group>`.
 */
export function KeybindingSettingsSections(props: { readonly environmentId: string | null }) {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const upsert = useAtomCommand(serverEnvironment.upsertKeybinding, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.removeKeybinding, { reportFailure: false });
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const reference = selectedTargets[0] ?? null;
  // Keybindings belong to a machine, never a project, and a save goes to every selected one.
  const canWrite =
    selectedProjectKey === null &&
    selectedTargets.length > 0 &&
    selectedTargets.every((target) => writable.has(target.environmentId));
  if (reference === null) return null;
  const rows = buildKeybindingRows(
    mergeWithDefaultKeybindings(reference.serverConfig.keybindings),
    { useMetaForMod: USE_META_FOR_MOD, resolve: m },
  );

  const run = async (
    title: string,
    call: (environmentId: EnvironmentId) => ReturnType<typeof upsert> | ReturnType<typeof remove>,
  ) => {
    if (!canWrite || saving) return false;
    setSaving(true);
    const results = await Promise.all(selectedTargets.map((target) => call(target.environmentId)));
    setSaving(false);
    const failed = results.find((result) => result._tag === "Failure");
    if (failed === undefined) return true;
    if (!isAtomCommandInterrupted(failed))
      Dialog.alert(title, errorDisplayMessage(squashAtomCommandFailure(failed), m) ?? undefined);
    return false;
  };
  const save = (input: ServerUpsertKeybindingInput) =>
    run(gt`Unable to save keybinding`, (environmentId) =>
      upsert({ environmentId, input: keybindingSaveInput(input) }),
    );
  const removeRow = (row: KeybindingRow) =>
    run(gt`Unable to remove keybinding`, (environmentId) =>
      remove({ environmentId, input: keybindingRowTarget(row) }),
    );

  return groupKeybindingRows(rows).map((group) => (
    <SettingsSectionViews
      key={group.id}
      sectionId={`keybindings-${group.id}`}
      environmentId={props.environmentId}
    >
      <SettingsSection title={m(group.title)}>
        {group.rows.map((row) =>
          editing === row.id ? (
            <KeybindingRowEditor
              key={row.id}
              row={row}
              rows={rows}
              disabled={!canWrite || saving}
              onClose={() => setEditing(null)}
              onSave={async (input) => {
                if (await save(input)) setEditing(null);
              }}
              onReset={async () => {
                const input = resetKeybindingInput(row);
                if (input && (await save(input))) setEditing(null);
              }}
              onUnassign={async () => {
                const input = unassignKeybindingInput(row);
                if (input && (await save(input))) setEditing(null);
              }}
              onRemove={async () => {
                if (await removeRow(row)) setEditing(null);
              }}
            />
          ) : (
            <ListRow
              key={row.id}
              label={commandLabel(row.command, m)}
              detail={
                row.isUnassigned || row.binding === null
                  ? gt({ context: "keyboard shortcut with no key assigned" })`Unassigned`
                  : formatShortcutLabel(row.binding.shortcut, USE_META_FOR_MOD)
              }
              description={[
                row.source === "Default" ? null : m(KEYBINDING_SOURCE_LABELS[row.source]),
                row.isUnassigned || row.when.length === 0 ? null : row.when,
              ]
                .filter(Boolean)
                .join(" · ")}
              problem={
                row.conflicts.length > 0
                  ? gt`Also used by ${{ commands: row.conflicts.join(", ") }}`
                  : undefined
              }
              disabled={!canWrite}
              onPress={() => setEditing(row.id)}
            />
          ),
        )}
      </SettingsSection>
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
  const gt = useGT();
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
    <View className="gap-2 bg-grouped-card pb-3">
      <Text textRole="headline" className="px-4 pt-3 text-foreground">
        {commandLabel(row.command, m)}
      </Text>
      <ListInputRow
        label={gt`Shortcut`}
        value={key}
        onChangeText={setKey}
        placeholder="mod+shift+k"
        keyboard="verbatim"
        disabled={props.disabled}
        autoFocus
      />
      <ListInputRow
        label={gt`When`}
        value={when}
        onChangeText={setWhen}
        placeholder={gt`Always`}
        keyboard="verbatim"
        disabled={props.disabled}
      />
      <Text textRole="footnote" className="px-4 text-foreground-muted">
        {key.trim().length > 0 && !keyValid
          ? gt`Use modifiers and a key joined by +, such as mod+shift+k.`
          : !parsedWhen.ok
            ? parsedWhen.message
            : conflicts.length > 0
              ? gt`Also used by ${{ commands: conflicts.join(", ") }}`
              : gt`mod is ⌘ on a Mac and Ctrl elsewhere.`}
      </Text>
      <View className="flex-row flex-wrap gap-2 px-4">
        <Button
          label={gt`Save`}
          tone="primary"
          size="compact"
          disabled={!canSave}
          onPress={() => props.onSave(keybindingRowSaveInput(row, draft))}
        />
        {row.binding !== null && !row.isUnassigned ? (
          <Button
            label={gt`Add as another shortcut`}
            size="compact"
            disabled={!canSave || key.trim() === row.key}
            onPress={() => props.onSave(keybindingRowSaveInput(row, draft, true))}
          />
        ) : null}
        {actions.canReset ? (
          <Button
            label={gt`Reset to default`}
            size="compact"
            disabled={props.disabled}
            onPress={props.onReset}
          />
        ) : null}
        {actions.canUnassign ? (
          <Button
            label={gt({ context: "verb, removes the key from a keyboard shortcut" })`Unassign`}
            tone="danger"
            size="compact"
            disabled={props.disabled}
            onPress={props.onUnassign}
          />
        ) : null}
        {actions.canRemove ? (
          <Button
            label={gt({ context: "verb, removes a keybinding" })`Remove`}
            tone="danger"
            size="compact"
            disabled={props.disabled}
            onPress={props.onRemove}
          />
        ) : null}
        <Button label={gt`Cancel`} tone="text" size="compact" onPress={props.onClose} />
      </View>
    </View>
  );
}
