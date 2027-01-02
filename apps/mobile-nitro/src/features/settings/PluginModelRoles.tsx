import { useAtomValue } from "@effect/atom-react";
import {
  getDescriptorStringValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import {
  type DraftSeat,
  draftSeats,
  MAX_MODEL_ROLE_SEATS,
  type ModelRoleSeats,
  moveSeat,
  parseExclusions,
  pluginRoleSettings,
  previousRoles,
  rolesAtEffort,
  seatsToSave,
} from "@t3tools/client-runtime/pluginCatalog/modelRoles";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { PluginModelRoleSeat, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import {
  MODEL_ROLE_EFFORTS,
  modelExclusion,
  pickModelRoleSeat,
  type ResolvedModelRole,
} from "@t3tools/shared/modelRoles";
import { msg, part, plural } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, chooseOption, showAlert } from "../../ui/uikit.ts";
import {
  buildModelOptions,
  findModelOption,
  optionDescriptors,
  withOption,
} from "../modelPicker/modelOptions.ts";
import { ActionRow, FieldRow, SETTINGS_SECTION_GAP, TextBlock, ToggleRow } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { SelectRow } from "./PluginSelectRow.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const EFFORT_LABELS = {
  low: msg({ context: "reasoning level" })`Low`,
  medium: msg({ context: "reasoning level" })`Medium`,
  high: msg({ context: "reasoning level" })`High`,
  xhigh: msg({ context: "reasoning level" })`Extra high`,
  max: msg({ context: "reasoning level" })`Max`,
};

type RoleChanges = NonNullable<ServerSettingsPatch["setPluginModelRoles"]>;

export function PluginModelRoles(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const { environmentId, pluginId } = props;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const resolved = pluginRoleSettings(config, pluginId);
  if (!config || !resolved) return null;

  const { roles } = resolved;
  const { settings, managedPolicy } = config;
  const lock = (path: string) =>
    isManagedSettingPath(managedPolicy, path)
      ? m(msg`Managed by ${{ organization: managedPolicy?.organization }}.`)
      : !canWrite
        ? m(msg("This connection cannot change environment settings."))
        : undefined;
  const reason = lock("pluginModelRoles");
  const disabled = pending || reason !== undefined;
  const exclusions = settings.pluginModelExclusions[pluginId] ?? [];
  const rules = settings.pluginModelPreferences[pluginId] ?? "";
  const chosen = roles.filter((role) => role.chosen);
  const save = async (patch: ServerSettingsPatch) => {
    if (pending || !canWrite) return false;
    setPending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
    setPending(false);
    const problem = pluginCommandProblem(result, m);
    if (problem !== null) alert(m(msg("Model preferences not saved")), problem);
    return problem === null;
  };
  const saveAll = async (changes: RoleChanges, title: string, description = "") => {
    if (disabled || !(await save({ setPluginModelRoles: changes }))) return;
    const choice = await showAlert(title, description, [
      { title: m(msg("Undo")) },
      { title: m(msg("OK")) },
    ]);
    if (choice === 0) {
      await save({
        setPluginModelRoles: previousRoles(Object.keys(changes), settings.pluginModelRoles),
      });
    }
  };
  const setEffort = async () => {
    const index = await chooseOption(
      m(msg("Reasoning for all")),
      MODEL_ROLE_EFFORTS.map((level) => ({ title: m(EFFORT_LABELS[level]), selected: false })),
    );
    const effort = MODEL_ROLE_EFFORTS[index];
    if (!effort) return;
    const { changes, incomplete } = rolesAtEffort(
      roles,
      settings.pluginModelRoles,
      effort,
      (selection) =>
        findModelOption(config, buildModelOptions(config, selection, null), selection)?.capabilities
          ?.optionDescriptors ?? [],
    );
    const count = Object.keys(changes).length;
    const level = m(EFFORT_LABELS[effort]);
    if (count === 0) {
      alert(
        m(msg("Reasoning for all")),
        m(msg`Every model already uses ${{ level }}, or the nearest level it has`),
      );
      return;
    }
    await saveAll(
      changes,
      m(
        msg`${plural(
          { count },
          {
            one: part`Set reasoning to ${{ level }} in ${{ count }} role`,
            other: part`Set reasoning to ${{ level }} in ${{ count }} roles`,
          },
        )}`,
      ),
      incomplete > 0
        ? m(msg("Default models you can't use now were left out. Reset a role to get them back."))
        : undefined,
    );
  };

  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <SettingsSectionViews sectionId="plugin-model-roles" environmentId={environmentId}>
        <GroupedSection separated title={m(msg("Models"))} footer={reason}>
          {roles.map((role) => {
            const open = expanded === role.id;
            const mode =
              role.role.kind === "panel"
                ? m(msg("All models together"))
                : m(msg("One model per task"));
            return (
              <View key={role.id}>
                <GroupedRow
                  icon={open ? "chevron.down" : "chevron.right"}
                  title={role.role.title}
                  titleLines={0}
                  subtitle={role.chosen ? mode : `${mode} · ${m(msg("Plugin default"))}`}
                  onPress={() => setExpanded(open ? null : role.id)}
                />
                {open ? (
                  <RoleEditor
                    config={config}
                    role={role}
                    disabled={disabled}
                    exclusions={exclusions}
                    onSave={(seats) => void save({ setPluginModelRoles: { [role.id]: seats } })}
                  />
                ) : null}
              </View>
            );
          })}
          <ActionRow
            icon="brain"
            title={m(msg("Reasoning for all"))}
            line={m(msg("Each model gets this level or the nearest one it has."))}
            disabled={disabled}
            onPress={() => void setEffort()}
          />
          {chosen.length > 0 ? (
            <ActionRow
              icon="arrow.uturn.backward"
              title={m(msg("Reset all"))}
              disabled={disabled}
              onPress={() =>
                void saveAll(
                  Object.fromEntries(chosen.map(({ id }) => [id, null])),
                  m(msg("All roles use the plugin's defaults")),
                )
              }
            />
          ) : null}
        </GroupedSection>
      </SettingsSectionViews>
      <RoleText
        key={`exclusions:${exclusions.join("\n")}`}
        title={m(msg("Never use"))}
        description={m(
          msg(
            "T3 Code enforces this list: it never picks a matching model for a role, even one you chose above. Roles that use the thread's model still follow the thread. Write one entry per line. An entry matches part of a model's name, its ID or its provider's ID.",
          ),
        )}
        value={exclusions.join("\n")}
        lock={lock("pluginModelExclusions")}
        pending={pending}
        onSave={(text) => save({ setPluginModelExclusions: { [pluginId]: parseExclusions(text) } })}
      />
      <RoleText
        key={`rules:${rules}`}
        title={m(msg("Your rules"))}
        description={m(
          msg(
            "Advice for agents when they suggest models for this plugin. T3 Code does not enforce it. To rule out a model, use Never use.",
          ),
        )}
        value={rules}
        maxLength={4096}
        lock={lock("pluginModelPreferences")}
        pending={pending}
        onSave={(text) => save({ setPluginModelPreferences: { [pluginId]: text.trim() } })}
      />
    </View>
  );
}

function RoleEditor(props: {
  readonly config: ServerConfig;
  readonly role: ResolvedModelRole;
  readonly exclusions: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onSave: (seats: ModelRoleSeats | null) => void;
}) {
  const m = useMessages();
  const { config, role, disabled, onSave } = props;
  const draft = draftSeats(role, config.settings.pluginModelRoles);
  const change = (next: ReadonlyArray<DraftSeat>) => onSave(seatsToSave(role.role.kind, next));

  return (
    <>
      {role.role.description ? <TextBlock lines={[role.role.description]} /> : null}
      {role.seats.map((seat, index) => {
        const current = draft[index];
        const automatic = current?.kind === "auto" ? current : null;
        const selection =
          current?.kind === "model"
            ? current.selection
            : seat.kind === "model"
              ? seat.selection
              : null;
        const options = buildModelOptions(config, selection, null);
        const option = findModelOption(config, options, selection);
        const name = m(msg`${{ role: role.role.title }}, model ${{ number: index + 1 }}`);
        const model = option?.label ?? selection?.model;
        const title = automatic
          ? model
            ? m(msg`Automatic: ${{ model }}`)
            : m(msg({ context: "T3 chooses the model" })`Automatic`)
          : (model ??
            (seat.kind === "unavailable" ? seat.wanted : m(msg("Same model as the thread"))));
        const replace = (next: PluginModelRoleSeat) =>
          change(draft.map((other, position) => (position === index ? next : other)));

        const choose = async () => {
          const available = options.filter(
            ({ label, selection }) =>
              modelExclusion(props.exclusions, selection.instanceId, {
                name: label,
                slug: selection.model,
              }) === undefined,
          );
          const choices = [
            {
              title: m(msg("Use the thread's model")),
              selected: current?.kind === "inherit",
              next: { kind: "inherit" },
            },
            {
              title: m(msg("Choose automatically")),
              selected: automatic !== null,
              next: { kind: "auto" },
            },
            ...available.map((entry) => ({
              title: `${entry.label} · ${entry.providerLabel}`,
              selected:
                current?.kind === "model" &&
                option === entry &&
                seat.kind === "model" &&
                !seat.problem,
              next: { kind: "model" as const, selection: entry.selection },
            })),
          ] as const;
          const choice = choices[await chooseOption(name, choices)];
          if (choice && !choice.selected) replace(choice.next);
        };
        const actions = [
          {
            id: "up",
            title: m(msg("Move up")),
            disabled: index === 0,
            run: () => change(moveSeat(draft, index, index - 1)),
          },
          {
            id: "down",
            title: m(msg("Move down")),
            disabled: index === draft.length - 1,
            run: () => change(moveSeat(draft, index, index + 1)),
          },
          {
            id: "remove",
            title: m(msg({ context: "verb, removes a model from a list" })`Remove`),
            destructive: true,
            run: () => change(draft.filter((_, position) => position !== index)),
          },
        ];
        const problem = seat.kind !== "inherit" ? seat.problem : undefined;
        const pick = problem ? pickModelRoleSeat(role, index + 1) : null;
        const warning =
          pick?.type === "picked"
            ? [
                problem === "excluded"
                  ? m(msg`Never use rules out ${{ model: title }}.`)
                  : problem === "no-other-maker"
                    ? m(msg("You have no model from another maker for this seat."))
                    : m(msg("Model unavailable")),
                pick.target.kind === "model"
                  ? m(
                      msg`T3 Code uses ${{ model: pick.target.selection.model }} on ${{ provider: pick.target.selection.instanceId }} instead.`,
                    )
                  : m(msg("T3 Code uses the thread's model instead.")),
              ].join(" ")
            : undefined;

        return (
          <View key={name}>
            <GroupedRow
              title={title}
              titleLines={0}
              subtitle={[
                [
                  m(msg`Model ${{ label: index + 1 }}`),
                  option?.providerLabel ?? selection?.instanceId,
                ]
                  .filter(Boolean)
                  .join(" · "),
                warning,
              ]
                .filter(Boolean)
                .join("\n")}
              subtitleLines={0}
              disabled={disabled}
              onPress={() => void choose()}
              chevron={draft.length === 1}
              accessory={
                draft.length > 1 ? (
                  <EllipsisMenu
                    accessibilityTitle={m(msg`Change ${{ seat: name }}`)}
                    disabled={disabled}
                    items={actions}
                    onSelect={(id) => actions.find((action) => action.id === id)?.run()}
                  />
                ) : null
              }
            />
            {automatic ? (
              <SelectRow
                label={m(msg({ context: "model option name" })`Reasoning`)}
                disabled={disabled}
                selected={automatic.effort ?? ""}
                options={[
                  {
                    value: "",
                    label: m(msg({ context: "reasoning level of the model itself" })`Default`),
                  },
                  ...MODEL_ROLE_EFFORTS.map((value) => ({ value, label: m(EFFORT_LABELS[value]) })),
                ]}
                onSelect={(value) => {
                  const effort = MODEL_ROLE_EFFORTS.find((level) => level === value);
                  replace(effort ? { kind: "auto", effort } : { kind: "auto" });
                }}
              />
            ) : selection && seat.kind === "model" && !seat.problem ? (
              optionDescriptors(option, selection).map((descriptor) => {
                const change = (value: string | boolean) =>
                  replace({
                    kind: "model",
                    selection: withOption(option, selection, descriptor.id, value),
                  });
                return descriptor.type === "boolean" ? (
                  <ToggleRow
                    key={descriptor.id}
                    title={descriptor.label}
                    disabled={disabled}
                    value={getProviderOptionCurrentValue(descriptor, selection) === true}
                    onChange={change}
                  />
                ) : (
                  <SelectRow
                    key={descriptor.id}
                    label={descriptor.label}
                    selected={getDescriptorStringValue(descriptor, selection) ?? ""}
                    options={selectableProviderOptionChoices(descriptor).map(({ id, label }) => ({
                      value: id,
                      label,
                    }))}
                    disabled={disabled}
                    onSelect={change}
                  />
                );
              })
            ) : null}
          </View>
        );
      })}
      {draft.length < MAX_MODEL_ROLE_SEATS ? (
        <ActionRow
          icon="plus"
          title={m(msg`Add a model to ${{ role: role.role.title }}`)}
          disabled={disabled}
          onPress={() => change([...draft, { kind: "inherit" }])}
        />
      ) : null}
      {role.chosen ? (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset to the plugin's defaults"))}
          disabled={disabled}
          onPress={() => onSave(null)}
        />
      ) : null}
    </>
  );
}

function RoleText(props: {
  readonly title: string;
  readonly description: string;
  readonly value: string;
  readonly maxLength?: number;
  readonly lock: string | undefined;
  readonly pending: boolean;
  readonly onSave: (text: string) => Promise<boolean>;
}) {
  const m = useMessages();
  const [text, setText] = useState(props.value);
  const [revision, setRevision] = useState(0);
  const disabled = props.pending || props.lock !== undefined;
  const save = async () => {
    if (await props.onSave(text)) {
      setText(props.value);
      setRevision((current) => current + 1);
    }
  };
  return (
    <GroupedSection separated footer={props.lock ?? props.description}>
      <FieldRow
        key={revision}
        label={props.title}
        defaultValue={text}
        multiline
        verbatim
        disabled={disabled}
        takesEdit={(_, next) => props.maxLength !== undefined && next.length > props.maxLength}
        onChange={setText}
      />
      {text !== props.value ? (
        <ActionRow
          icon="checkmark"
          title={m(msg("Save"))}
          disabled={disabled}
          onPress={() => void save()}
        />
      ) : null}
    </GroupedSection>
  );
}
