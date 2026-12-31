import { useAtomValue } from "@effect/atom-react";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  draftSeats,
  MAX_MODEL_ROLE_SEATS,
  moveSeat,
  parseExclusions,
  pluginRoleSettings,
  previousRoles,
  rolesAtEffort,
  seatsToSave,
  type DraftSeat,
  type ModelRoleSeats,
} from "@t3tools/client-runtime/pluginCatalog/modelRoles";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { PluginModelRoleSeat, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/shared/model";
import {
  MODEL_ROLE_EFFORTS,
  modelExclusion,
  pickModelRoleSeat,
  type ModelRoleEffort,
  type ResolvedModelRole,
} from "@t3tools/shared/modelRoles";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Keyboard, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { buildModelMenuActions, buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSectionViews } from "./components/SettingsSectionViews";

const EFFORT_LABELS = {
  low: msg({ context: "reasoning level" })`Low`,
  medium: msg({ context: "reasoning level" })`Medium`,
  high: msg({ context: "reasoning level" })`High`,
  xhigh: msg({ context: "reasoning level" })`Extra high`,
  max: msg({ context: "reasoning level" })`Max`,
};

type RoleChanges = Readonly<Record<string, ModelRoleSeats | null>>;

export function PluginModelRoles(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pluginId: string;
}) {
  const { environmentId, label, pluginId } = props;
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const gt = useGT();
  const m = useMessages();
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (!serverConfig) return null;
  const modelSettings = pluginRoleSettings(serverConfig, pluginId);
  if (!modelSettings) return null;
  const { roles } = modelSettings;
  const { settings, providers, managedPolicy } = serverConfig;
  const lock = (path: string) =>
    isManagedSettingPath(managedPolicy, path)
      ? gt`Managed by ${{ organization: managedPolicy?.organization }}.`
      : !canWrite
        ? gt`This connection cannot change environment settings.`
        : undefined;
  const roleLock = lock("pluginModelRoles");
  const disabled = saving || roleLock !== undefined;
  const exclusions = settings.pluginModelExclusions[pluginId] ?? [];
  const chosen = roles.filter((role) => role.chosen);
  const save = async (patch: ServerSettingsPatch) => {
    if (!canWrite || saving) return false;
    setSaving(true);
    const result = await update({ environmentId, input: { patch } });
    setSaving(false);
    const problem = pluginCommandProblem(result, m);
    if (problem !== null) Dialog.alert(gt`Model preferences not saved`, problem);
    return problem === null;
  };
  const saveAll = async (changes: RoleChanges, title: string, detail?: string) => {
    const undo = previousRoles(Object.keys(changes), settings.pluginModelRoles);
    if (await save({ setPluginModelRoles: changes })) {
      Dialog.alert(title, detail, [
        { text: gt`Undo`, onPress: () => void save({ setPluginModelRoles: undo }) },
        { text: gt`OK` },
      ]);
    }
  };
  const setEffort = (effort: ModelRoleEffort) => {
    const { changes, incomplete } = rolesAtEffort(
      roles,
      settings.pluginModelRoles,
      effort,
      (selection) =>
        providers
          .find(({ instanceId }) => instanceId === selection.instanceId)
          ?.models.find(({ slug }) => slug === selection.model)?.capabilities?.optionDescriptors ??
        [],
    );
    const count = Object.keys(changes).length;
    const level = m(EFFORT_LABELS[effort]);
    if (count === 0) {
      Dialog.alert(gt`Every model already uses ${{ level }}, or the nearest level it has`);
      return;
    }
    void saveAll(
      changes,
      gt`${plural(
        { count },
        {
          one: part`Set reasoning to ${{ level }} in ${{ count }} role`,
          other: part`Set reasoning to ${{ level }} in ${{ count }} roles`,
        },
      )}`,
      incomplete > 0
        ? gt`Default models you can't use now were left out. Reset a role to get them back.`
        : undefined,
    );
  };

  return (
    <>
      <SettingsSectionViews sectionId="plugin-model-roles" environmentId={environmentId}>
        <SettingsSection title={gt`Models`} separated footer={roleLock}>
          <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
            <T>
              Choose what this plugin's agents run on. Changes apply to new tasks on{" "}
              <Var>{label}</Var>. Roles with one model per task use the first that works, unless the
              agent picks another. Automatic follows the models you have: the thread's model first,
              then your starred models and each provider's default, with a different maker for each
              seat.
            </T>
          </Text>
          {roles.map((role) => {
            const open = expanded === role.id;
            const mode =
              role.role.kind === "panel" ? gt`All models together` : gt`One model per task`;
            return (
              <View key={role.id}>
                <ListActionRow
                  icon={open ? "chevron.down" : "chevron.right"}
                  label={role.role.title}
                  description={[mode, !role.chosen && gt`Plugin default`]
                    .filter(Boolean)
                    .join(" · ")}
                  onPress={() => setExpanded(open ? null : role.id)}
                />
                {open ? (
                  <RoleEditor
                    config={serverConfig}
                    exclusions={exclusions}
                    role={role}
                    disabled={disabled}
                    onSave={(seats) => void save({ setPluginModelRoles: { [role.id]: seats } })}
                  />
                ) : null}
              </View>
            );
          })}
          <EffortPicker disabled={disabled} onChange={setEffort} />
          {chosen.length > 0 ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Reset all`}
              disabled={disabled}
              onPress={() =>
                void saveAll(
                  Object.fromEntries(chosen.map(({ id }) => [id, null])),
                  gt`All roles use the plugin's defaults`,
                )
              }
            />
          ) : null}
        </SettingsSection>
      </SettingsSectionViews>
      <RoleText
        label={gt`Never use`}
        description={gt`T3 Code enforces this list: it never picks a matching model for a role, even one you chose above. Roles that use the thread's model still follow the thread. Write one entry per line. An entry matches part of a model's name, its ID or its provider's ID.`}
        value={exclusions.join("\n")}
        lock={lock("pluginModelExclusions")}
        saving={saving}
        onSave={(text) => save({ setPluginModelExclusions: { [pluginId]: parseExclusions(text) } })}
      />
      <RoleText
        label={gt`Your rules`}
        description={gt`Advice for agents when they suggest models for this plugin. T3 Code does not enforce it. To rule out a model, use Never use.`}
        value={settings.pluginModelPreferences[pluginId] ?? ""}
        placeholder={gt`For example: keep reviews on two different makers, and use cheaper models for small jobs.`}
        maxLength={4096}
        lock={lock("pluginModelPreferences")}
        saving={saving}
        onSave={(text) => save({ setPluginModelPreferences: { [pluginId]: text.trim() } })}
      />
    </>
  );
}

function RoleEditor(props: {
  readonly config: ServerConfig;
  readonly exclusions: ReadonlyArray<string>;
  readonly role: ResolvedModelRole;
  readonly disabled: boolean;
  readonly onSave: (seats: ModelRoleSeats | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { role, config, disabled, exclusions, onSave } = props;
  const draft = draftSeats(role, config.settings.pluginModelRoles);
  const change = (next: ReadonlyArray<DraftSeat>) => onSave(seatsToSave(role.role.kind, next));
  const models = buildModelOptions(config, null, undefined, null).filter(
    (option) =>
      modelExclusion(exclusions, option.providerKey, { slug: option.slug, name: option.label }) ===
      undefined,
  );
  const groups = groupByProvider(models);
  const modelName = (selection: ModelSelection) => {
    const option = models.find(
      (model) =>
        model.selection.instanceId === selection.instanceId &&
        model.selection.model === selection.model,
    );
    return option
      ? `${option.providerLabel} · ${option.label}`
      : `${selection.instanceId} / ${selection.model}`;
  };

  return (
    <>
      <Text className="px-4 pb-3 text-sm text-foreground-muted">{role.role.description}</Text>
      {role.seats.map((seat, index) => {
        const current = draft[index];
        const selected = current?.kind === "model" ? current.selection : null;
        const automatic = current?.kind === "auto";
        const label = automatic
          ? seat.kind === "model"
            ? gt`Automatic: ${{ model: modelName(seat.selection) }}`
            : gt({ context: "T3 chooses the model" })`Automatic`
          : selected
            ? modelName(selected)
            : seat.kind === "unavailable"
              ? seat.wanted
              : gt`Same model as the thread`;
        const replace = (next: PluginModelRoleSeat) =>
          change(draft.map((other, position) => (position === index ? next : other)));
        const select = (id: string) => {
          if (id === "inherit") return replace({ kind: "inherit" });
          if (id === "auto") return replace({ kind: "auto" });
          if (id === "up") return change(moveSeat(draft, index, index - 1));
          if (id === "down") return change(moveSeat(draft, index, index + 1));
          if (id === "remove") return change(draft.filter((_, position) => position !== index));
          const model = models.find((option) => `model:${option.key}` === id);
          if (model) replace({ kind: "model", selection: model.selection });
        };
        const problem = seat.kind === "inherit" ? undefined : seat.problem;
        const pick = problem ? pickModelRoleSeat(role, index + 1) : null;
        return (
          // oxlint-disable-next-line react/no-array-index-key -- a seat is its position
          <View key={index}>
            <SettingsSelectRow
              wrap
              borderTop
              label={gt`Model ${{ label: index + 1 }}`}
              value={label}
              actions={
                disabled
                  ? []
                  : [
                      {
                        id: "inherit",
                        title: gt`Use the thread's model`,
                        state: current?.kind === "inherit" ? "on" : undefined,
                        attributes: { disabled: current?.kind === "inherit" },
                      },
                      {
                        id: "auto",
                        title: gt`Choose automatically`,
                        state: automatic ? "on" : undefined,
                        attributes: { disabled: automatic },
                      },
                      ...buildModelMenuActions(groups, selected, m),
                      ...(index > 0 ? [{ id: "up", title: gt`Move up` }] : []),
                      ...(index < draft.length - 1 ? [{ id: "down", title: gt`Move down` }] : []),
                      ...(draft.length > 1
                        ? [
                            {
                              id: "remove",
                              title: gt({ context: "verb, removes a model from a list" })`Remove`,
                              attributes: { destructive: true },
                            },
                          ]
                        : []),
                    ]
              }
              onSelect={select}
            />
            {pick?.type === "picked" ? (
              <Text className="px-4 pb-3 text-sm text-warning-foreground">
                {problem === "excluded"
                  ? gt`Never use rules out ${{ model: label }}.`
                  : problem === "no-other-maker"
                    ? gt`You have no model from another maker for this seat.`
                    : gt`Model unavailable`}{" "}
                {pick.target.kind === "model"
                  ? gt`T3 Code uses ${{ model: pick.target.selection.model }} on ${{ provider: pick.target.selection.instanceId }} instead.`
                  : gt`T3 Code uses the thread's model instead.`}
              </Text>
            ) : null}
            {automatic ? (
              <EffortPicker
                automatic
                disabled={disabled}
                effort={current.effort}
                onChange={(effort) => replace(effort ? { kind: "auto", effort } : { kind: "auto" })}
              />
            ) : selected && !problem ? (
              <ModelTraits
                config={config}
                selection={selected}
                disabled={disabled}
                onChange={(selection) => replace({ kind: "model", selection })}
              />
            ) : null}
          </View>
        );
      })}
      {draft.length < MAX_MODEL_ROLE_SEATS ? (
        <ListActionRow
          icon="plus"
          label={gt`Add a model to ${{ role: role.role.title }}`}
          disabled={disabled}
          onPress={() => change([...draft, { kind: "inherit" }])}
        />
      ) : null}
      {role.chosen ? (
        <ListActionRow
          icon="arrow.uturn.backward"
          label={gt`Reset to the plugin's defaults`}
          disabled={disabled}
          onPress={() => onSave(null)}
        />
      ) : null}
    </>
  );
}

function ModelTraits(props: {
  readonly config: ServerConfig;
  readonly selection: ModelSelection;
  readonly disabled: boolean;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const { selection, disabled } = props;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.config.providers
      .find(({ instanceId }) => instanceId === selection.instanceId)
      ?.models.find(({ slug }) => slug === selection.model)?.capabilities,
    selections: selection.options,
  });
  const change = (id: string, value: string | boolean) => {
    const options = applyProviderOptionSelection(descriptors, { id, value });
    if (options) props.onChange({ ...selection, options });
  };
  return descriptors.map((descriptor) =>
    descriptor.type === "boolean" ? (
      <SettingsSwitchRow
        key={descriptor.id}
        label={descriptor.label}
        value={descriptor.currentValue ?? false}
        disabled={disabled}
        onValueChange={(value) => change(descriptor.id, value)}
      />
    ) : (
      <SettingsSelectRow
        key={descriptor.id}
        wrap
        label={descriptor.label}
        value={getProviderOptionCurrentLabel(descriptor, selection) ?? ""}
        actions={
          disabled
            ? []
            : selectableProviderOptionChoices(descriptor).map(({ id, label }) => ({
                id,
                title: label,
                state:
                  id === getProviderOptionCurrentValue(descriptor, selection) ? "on" : undefined,
              }))
        }
        onSelect={(value) => change(descriptor.id, value)}
      />
    ),
  );
}

function EffortPicker(
  props: { readonly disabled: boolean } & (
    | { readonly automatic?: false; readonly onChange: (effort: ModelRoleEffort) => void }
    | {
        readonly automatic: true;
        readonly effort: ModelRoleEffort | undefined;
        readonly onChange: (effort: ModelRoleEffort | undefined) => void;
      }
  ),
) {
  const gt = useGT();
  const m = useMessages();
  const selected = props.automatic ? props.effort : undefined;
  const defaultLabel = gt({ context: "reasoning level of the model itself" })`Default`;
  return (
    <SettingsSelectRow
      wrap
      label={
        props.automatic ? gt({ context: "model option name" })`Reasoning` : gt`Reasoning for all`
      }
      value={selected ? m(EFFORT_LABELS[selected]) : props.automatic ? defaultLabel : ""}
      actions={
        props.disabled
          ? []
          : [
              ...(props.automatic
                ? [
                    {
                      id: "default",
                      title: defaultLabel,
                      state: !selected ? ("on" as const) : undefined,
                    },
                  ]
                : []),
              ...MODEL_ROLE_EFFORTS.map((id) => ({
                id,
                title: m(EFFORT_LABELS[id]),
                state: id === selected ? ("on" as const) : undefined,
              })),
            ]
      }
      onSelect={(id) => {
        const effort = MODEL_ROLE_EFFORTS.find((level) => level === id);
        if (effort) props.onChange(effort);
        else if (props.automatic) props.onChange(undefined);
      }}
    />
  );
}

function RoleText(props: {
  readonly label: string;
  readonly value: string;
  readonly description: string;
  readonly placeholder?: string;
  readonly maxLength?: number;
  readonly lock: string | undefined;
  readonly saving: boolean;
  readonly onSave: (value: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [edit, setEdit] = useState<string | undefined>(undefined);
  const disabled = props.lock !== undefined || props.saving;
  return (
    <SettingsSection title={props.label} footer={props.lock ?? props.description} separated>
      <AppTextInput
        accessibilityLabel={props.label}
        multiline
        scrollEnabled={false}
        autoCorrect={false}
        autoCapitalize="none"
        textAlignVertical="top"
        className="min-h-24 px-4 py-3 text-foreground"
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        editable={!disabled}
        value={edit ?? props.value}
        onChangeText={(text) => setEdit(text === props.value ? undefined : text)}
      />
      {edit !== undefined && edit !== props.value ? (
        <ListActionRow
          icon="checkmark"
          label={gt`Save`}
          disabled={disabled}
          onPress={async () => {
            Keyboard.dismiss();
            if (await props.onSave(edit)) setEdit(undefined);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}
