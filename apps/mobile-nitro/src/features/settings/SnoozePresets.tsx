import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  applySnoozePresetEdit,
  snoozePresetKey,
} from "@t3tools/client-runtime/snooze-preset-rules";
import {
  maxAmount,
  nextCandidate,
  sameSnoozePresets,
  SNOOZE_COPY,
  snoozeAmountChoices,
  snoozeMenuNow,
  snoozeTimeChoices,
  snoozeUpTo,
  splitMinutes,
  UNIT_LABELS,
  UNIT_MINUTES,
  WHEN_VALUES,
  whenLabel,
  withWhen,
  type DurationUnit,
} from "@t3tools/client-runtime/snooze-presets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  resolveSnoozePreset,
  resolveSnoozePresets,
  snoozePresetId,
} from "@t3tools/client-runtime/state/thread-settled";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESETS,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import { useState, useSyncExternalStore } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

/**
 * apps/mobile's SnoozePresets: one environment's snooze options, each edit applied to what the
 * environment holds when saved, so an option another device changed or removed is not brought back.
 */
export function SnoozePresets(props: { readonly environmentId: string | null }) {
  if (props.environmentId === null) return null;
  return (
    <SnoozePresetsForm
      key={props.environmentId}
      environmentId={EnvironmentId.make(props.environmentId)}
    />
  );
}

function SnoozePresetsForm(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const presets = useAtomValue(configAtom, (config) => config?.settings.snoozePresets);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [editing, setEditing] = useState<SnoozePresetSetting | null>(null);
  const [chosenUnit, setChosenUnit] = useState<DurationUnit | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  // The menu's labels follow the clock by the minute, as web's do.
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  if (!presets) return null;
  const canWrite = allowed && writable;
  const now = new Date(`${minute}:00Z`);

  const write = async (
    change: (
      current: ReadonlyArray<SnoozePresetSetting>,
    ) => ReadonlyArray<SnoozePresetSetting> | null,
  ) => {
    if (
      saving ||
      !appAtomRegistry.get(permission) ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    )
      return false;
    const live = appAtomRegistry.get(configAtom)?.settings.snoozePresets;
    const next = live ? change(live) : null;
    if (next === null) {
      setProblem(m(SNOOZE_COPY.changedElsewhere));
      setEditing(null);
      return false;
    }
    setSaving(true);
    setProblem(undefined);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch: { snoozePresets: next } },
    });
    setSaving(false);
    return result._tag === "Success";
  };

  const edit = async (next: SnoozePresetSetting) => {
    if (!editing) return;
    if (await write((current) => applySnoozePresetEdit(current, editing, next))) setEditing(next);
  };

  // As the menu lists them: soonest wake first, then those with no wake now.
  const rows = presets
    .map((preset) => ({ preset, resolved: resolveSnoozePreset(preset, now, undefined, m, locale) }))
    .sort((a, b) =>
      a.resolved === null
        ? b.resolved === null
          ? 0
          : 1
        : b.resolved === null
          ? -1
          : a.resolved.snoozedUntil.localeCompare(b.resolved.snoozedUntil),
    );
  const seenIds = new Set<string>();
  const seenWakes = new Set<string>();
  const menu = resolveSnoozePresets(now, { presets, locale }, m).map((preset) => preset.label);
  const unit =
    editing?.kind === "after"
      ? chosenUnit !== null && editing.minutes % UNIT_MINUTES[chosenUnit] === 0
        ? chosenUnit
        : splitMinutes(editing.minutes).unit
      : null;
  const amount = editing?.kind === "after" && unit ? editing.minutes / UNIT_MINUTES[unit] : 0;
  return (
    <SettingsSectionViews sectionId="snooze" environmentId={environmentId}>
      <GroupedSection
        key="snooze"
        title={m(SNOOZE_COPY.title)}
        footer={`${m(SNOOZE_COPY.description)}\n${
          menu.length === 0 ? m(SNOOZE_COPY.customOnly) : m(snoozeMenuNow(menu.join(" · ")))
        }`}
        problem={problem}
      >
        {rows.map(({ preset, resolved }) => {
          const note =
            resolved === null
              ? m(SNOOZE_COPY.passed)
              : seenIds.has(resolved.id)
                ? m(SNOOZE_COPY.duplicate)
                : seenWakes.has(resolved.snoozedUntil)
                  ? m(SNOOZE_COPY.sameTime)
                  : null;
          if (resolved) {
            seenIds.add(resolved.id);
            seenWakes.add(resolved.snoozedUntil);
          }
          return (
            <GroupedRow
              key={snoozePresetKey(preset)}
              title={
                resolved?.label ??
                whenLabel(preset.kind === "after" ? "after" : preset.day, m, locale)
              }
              detail={note ?? resolved?.whenLabel ?? ""}
              chevron
              disabled={!canWrite || saving}
              onPress={() => {
                setChosenUnit(null);
                setEditing(preset);
              }}
            />
          );
        })}
        <GroupedRow
          key="add"
          icon="plus"
          title={m(SNOOZE_COPY.add)}
          {...(presets.length >= MAX_SNOOZE_PRESETS
            ? { subtitle: m(snoozeUpTo(MAX_SNOOZE_PRESETS)) }
            : {})}
          tint={theme.primary}
          disabled={!canWrite || saving || presets.length >= MAX_SNOOZE_PRESETS}
          onPress={() =>
            void write((current) =>
              current.length >= MAX_SNOOZE_PRESETS ? null : [...current, nextCandidate(current)],
            )
          }
        />
        {sameSnoozePresets(presets, DEFAULT_SNOOZE_PRESETS) ? null : (
          <GroupedRow
            key="reset"
            icon="arrow.uturn.backward"
            title={m(SNOOZE_COPY.reset)}
            disabled={!canWrite || saving}
            onPress={() => void write(() => DEFAULT_SNOOZE_PRESETS)}
          />
        )}
      </GroupedSection>
      {editing ? (
        <GroupedSection
          key="snooze-editor"
          title={whenLabel(editing.kind === "after" ? "after" : editing.day, m, locale)}
        >
          <SelectRow
            label={m(SNOOZE_COPY.when)}
            selected={editing.kind === "after" ? "after" : editing.day}
            disabled={saving}
            options={WHEN_VALUES.map((value) => ({
              value,
              label: whenLabel(value, m, locale),
            }))}
            onSelect={(value) => {
              const next = withWhen(editing, value, { minutes: 60, time: "09:00" });
              if (next && snoozePresetId(next) !== snoozePresetId(editing)) void edit(next);
            }}
          />
          {editing.kind === "after" && unit ? (
            <>
              <SelectRow
                label={m(SNOOZE_COPY.amount)}
                selected={String(amount)}
                disabled={saving}
                options={snoozeAmountChoices(unit, amount).map((value) => ({
                  value: String(value),
                  label: String(value),
                }))}
                onSelect={(value) => {
                  const next = Math.min(maxAmount(unit), Math.max(1, Number(value)));
                  if (next !== amount)
                    void edit({ ...editing, minutes: next * UNIT_MINUTES[unit] });
                }}
              />
              <SelectRow
                label={m(SNOOZE_COPY.unit)}
                selected={unit}
                disabled={saving}
                options={(Object.keys(UNIT_MINUTES) as DurationUnit[]).map((value) => ({
                  value,
                  label: m(UNIT_LABELS[value]({ count: amount })),
                }))}
                onSelect={(value) => {
                  if (value !== "minutes" && value !== "hours" && value !== "days") return;
                  setChosenUnit(value);
                  const minutes = Math.min(amount, maxAmount(value)) * UNIT_MINUTES[value];
                  if (minutes !== editing.minutes) void edit({ ...editing, minutes });
                }}
              />
            </>
          ) : editing.kind === "at" ? (
            <SelectRow
              label={m(SNOOZE_COPY.time)}
              selected={editing.time}
              disabled={saving}
              options={snoozeTimeChoices(editing.time).map((time) => ({
                value: time,
                label: time,
              }))}
              onSelect={(time) => {
                if (time !== editing.time) void edit({ ...editing, time });
              }}
            />
          ) : null}
          <GroupedRow
            key="remove"
            title={m(SNOOZE_COPY.remove)}
            tint={theme.danger}
            disabled={!canWrite || saving}
            onPress={() =>
              void write((current) => applySnoozePresetEdit(current, editing, null)).then(
                (done) => done && setEditing(null),
              )
            }
          />
          <GroupedRow key="done" title={m(SNOOZE_COPY.done)} onPress={() => setEditing(null)} />
        </GroupedSection>
      ) : null}
    </SettingsSectionViews>
  );
}
