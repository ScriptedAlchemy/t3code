import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { PluginModelRoleSeat } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import {
  MODEL_ROLE_EFFORTS,
  modelExclusion,
  pickModelRoleSeat,
  resolveModelRoles,
  type ModelRoleEffort,
  type ModelRoleSeatProblem,
  type ResolvedModelRole,
  type ResolvedModelRoleSeat,
} from "@t3tools/shared/modelRoles";
import { msg, type Msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import * as Equal from "effect/Equal";
import { EllipsisIcon, GaugeIcon, PlusIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  draftSeats,
  MAX_MODEL_ROLE_SEATS,
  type ModelRoleSeats,
  moveSeat,
  parseExclusions,
  previousRoles,
  rolesAtEffort,
  seatsToSave,
  type DraftSeat,
} from "./PluginModelRoles.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useUpdateEnvironmentSettings } from "./useScopedSettings";

const ROLE_PATHS = ["pluginModelRoles"];
const RULES_PATHS = ["pluginModelPreferences"];
const EXCLUSION_PATHS = ["pluginModelExclusions"];
const MAX_RULES_LENGTH = 4096;
const MAX_SHOWN_EXCLUSIONS = 6;
const NO_EXCLUSIONS: ReadonlyArray<string> = [];

const EFFORT_LABELS: Record<ModelRoleEffort, string | Msg> = {
  low: msg({ context: "reasoning level" })`Low`,
  medium: msg({ context: "reasoning level" })`Medium`,
  high: msg({ context: "reasoning level" })`High`,
  xhigh: msg({ context: "reasoning level" })`Extra high`,
  max: msg({ context: "reasoning level" })`Max`,
};

/** The models a plugin's agents run on, and what T3 does now where one can't run. */
export function PluginModelRoles({
  plugin,
  environment,
}: {
  readonly plugin: ServerFeaturePlugin;
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = environment;
  const environmentSettings = useEnvironmentSettings(environmentId);
  // Targets show a save before its environment confirms it.
  const saved =
    useSettingsScope().targets.find((target) => target.environmentId === environmentId)?.settings ??
    environmentSettings;
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const update = useUpdateEnvironmentSettings(environmentId);
  const locked =
    useSettingsControlLock({ serverScoped: true, managedPaths: ROLE_PATHS }).reason !== undefined;

  const roles = resolveModelRoles([plugin], {
    providers,
    // Clients don't know which instances lack an adapter; the server still checks each task.
    capableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
    settings: saved,
    // What a new thread runs on. The server uses the thread's own model.
    parentSelection: saved.defaultModelSelection ?? undefined,
  });
  const exclusions = saved.pluginModelExclusions[plugin.pluginId] ?? NO_EXCLUSIONS;
  const entries = providerInstanceEntriesFor(providers, environmentSettings, null);
  const modelOptions = getCustomModelOptionsByInstance(environmentSettings, providers);

  const save = (changes: Readonly<Record<string, ModelRoleSeats | null>>) =>
    update({ setPluginModelRoles: changes });
  const saveAll = (
    changes: Readonly<Record<string, ModelRoleSeats | null>>,
    title: string,
    description?: string,
  ) => {
    const undo = previousRoles(Object.keys(changes), saved.pluginModelRoles);
    save(changes);
    const id = toastManager.add({
      type: "success",
      title,
      description,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(id);
          save(undo);
        },
      },
    });
  };
  const setEffort = (effort: ModelRoleEffort) => {
    const { changes, incomplete } = rolesAtEffort(
      roles,
      saved.pluginModelRoles,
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
      toastManager.add({
        type: "info",
        title: gt`Every model already uses ${{ level }}, or the nearest level it has`,
      });
      return;
    }
    saveAll(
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
  const chosen = roles.filter((role) => role.chosen);

  return (
    <SettingsSection
      id="plugin-model-roles"
      title={gt`Models`}
      description={
        <T>
          Choose what this plugin's agents run on. Changes apply to new tasks on <Var>{label}</Var>.
          Roles with one model per task use the first that works, unless the agent picks another.
          Automatic follows the models you have: the thread's model first, then your starred models
          and each provider's default, with a different maker for each seat.
        </T>
      }
      headerAction={
        <div className="flex flex-wrap items-center gap-1">
          {chosen.length > 0 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={locked}
              onClick={() =>
                saveAll(
                  Object.fromEntries(chosen.map(({ id }) => [id, null])),
                  gt`All roles use the plugin's defaults`,
                )
              }
            >
              <T>Reset all</T>
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="outline" disabled={locked} />}>
              <GaugeIcon />
              <T>Reasoning for all</T>
            </MenuTrigger>
            <MenuPopup align="end">
              {MODEL_ROLE_EFFORTS.map((effort) => (
                <MenuItem key={effort} onClick={() => setEffort(effort)}>
                  {m(EFFORT_LABELS[effort])}
                </MenuItem>
              ))}
              <MenuSeparator />
              <p className="max-w-56 px-2 py-1 text-xs text-muted-foreground">
                <T>Each model gets this level or the nearest one it has.</T>
              </p>
            </MenuPopup>
          </Menu>
        </div>
      }
    >
      {roles.map((role) => {
        const draft = draftSeats(role, saved.pluginModelRoles);
        const change = (next: ReadonlyArray<DraftSeat>) =>
          save({ [role.id]: seatsToSave(role.role.kind, next) });
        return (
          <SettingsRow
            key={role.id}
            serverScoped
            managedPaths={ROLE_PATHS}
            className="wrap-anywhere"
            title={role.role.title}
            description={role.role.description}
            status={<RoleSummary role={role} />}
            resetAction={
              role.chosen ? (
                <SettingResetButton
                  ariaLabel={gt`Reset ${{ role: role.role.title }} to the plugin's defaults`}
                  tooltip={gt`Reset to the plugin's defaults`}
                  onClick={() => save({ [role.id]: null })}
                />
              ) : null
            }
            control={
              <ol className="flex w-full flex-col gap-1.5 @min-[32rem]/settings-row:w-84">
                {role.seats.map((seat, index) => (
                  <ModelRoleSeat
                    // oxlint-disable-next-line react/no-array-index-key -- a seat is its position
                    key={index}
                    role={role}
                    index={index}
                    seat={seat}
                    draft={draft}
                    environment={environment}
                    providers={providers}
                    entries={entries}
                    modelOptions={modelOptions}
                    exclusions={exclusions}
                    disabled={locked}
                    onChange={change}
                  />
                ))}
              </ol>
            }
          />
        );
      })}
      <PluginModelExclusions
        key={`${environmentId}:exclusions:${exclusions.join("\n")}`}
        value={exclusions}
        providers={providers}
        onSave={(entries) => update({ setPluginModelExclusions: { [plugin.pluginId]: entries } })}
      />
      <PluginModelRules
        key={`${environmentId}:${saved.pluginModelPreferences[plugin.pluginId] ?? ""}`}
        value={saved.pluginModelPreferences[plugin.pluginId] ?? ""}
        onSave={(rules) => update({ setPluginModelPreferences: { [plugin.pluginId]: rules } })}
      />
    </SettingsSection>
  );
}

function RoleSummary({ role }: { readonly role: ResolvedModelRole }) {
  const gt = useGT();
  const missing = role.chosen ? 0 : role.role.defaults.length - role.seats.length;
  return (
    <>
      {role.role.kind === "panel" ? gt`All models together` : gt`One model per task`}
      {role.chosen ? null : ` · ${gt`Plugin default`}`}
      {missing > 0 ? (
        <span className="block">
          {gt`${plural(
            { count: missing },
            {
              one: part`Uses ${{ count: missing }} more model when you have one from another maker.`,
              other: part`Uses ${{ count: missing }} more models when you have some from other makers.`,
            },
          )}`}
        </span>
      ) : null}
    </>
  );
}

function ModelRoleSeat({
  role,
  index,
  seat,
  draft,
  environment,
  providers,
  entries,
  modelOptions,
  exclusions,
  disabled,
  onChange,
}: {
  readonly role: ResolvedModelRole;
  readonly index: number;
  readonly seat: ResolvedModelRoleSeat;
  readonly draft: ReadonlyArray<DraftSeat>;
  readonly environment: EnvironmentPresentation;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptions: ReturnType<typeof getCustomModelOptionsByInstance>;
  readonly exclusions: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (draft: ReadonlyArray<DraftSeat>) => void;
}) {
  const gt = useGT();
  const current = draft[index] ?? null;
  const automatic = current?.kind === "auto" ? current : null;
  // An automatic seat shows the model it runs on now.
  const selection =
    current?.kind === "model"
      ? current.selection
      : automatic && seat.kind === "model"
        ? seat.selection
        : null;
  const entry = entries.find(({ instanceId }) => instanceId === selection?.instanceId);
  const modelName = (instanceId: string, slug: string) =>
    providers
      .find((provider) => provider.instanceId === instanceId)
      ?.models.find((model) => model.slug === slug)?.name ?? slug;
  // The picker shows another model's name for one it doesn't list, such as one the user hid.
  const triggerLabel = automatic
    ? selection
      ? gt`Automatic: ${{ model: modelName(selection.instanceId, selection.model) }}`
      : gt({ context: "T3 chooses the model" })`Automatic`
    : selection === null
      ? seat.kind === "unavailable"
        ? seat.wanted
        : gt`Same model as the thread`
      : modelOptions.get(selection.instanceId)?.some(({ slug }) => slug === selection.model)
        ? undefined
        : modelName(selection.instanceId, selection.model);
  const name = gt`${{ role: role.role.title }}, model ${{ number: index + 1 }}`;
  const replace = (next: PluginModelRoleSeat) =>
    onChange(draft.map((other, position) => (position === index ? next : other)));
  const last = index === draft.length - 1;
  const full = draft.length >= MAX_MODEL_ROLE_SEATS;

  return (
    <li className="min-w-0 space-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1 @min-[32rem]/settings-row:flex-nowrap">
        <ProviderModelPicker
          environmentId={environment.environmentId}
          activeInstanceId={
            selection?.instanceId ??
            // Opens the list on a provider the user can pick from.
            resolveSelectableProviderInstanceEntry(entries, undefined)?.instanceId ??
            NO_PROVIDER_MODEL_SELECTION.instanceId
          }
          model={selection?.model ?? ""}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptions}
          disabled={disabled}
          popupAlign="end"
          triggerClassName={cn(
            SETTINGS_PICKER_TRIGGER_CLASSNAME,
            "flex-1 shrink text-start sm:max-w-none",
          )}
          triggerAriaLabel={`${name}: ${triggerLabel ?? (selection ? modelName(selection.instanceId, selection.model) : "")}`}
          {...(triggerLabel !== undefined && { triggerLabel })}
          getModelDisabledReason={(instanceId, slug) => {
            const model = providers
              .find((provider) => provider.instanceId === instanceId)
              ?.models.find((candidate) => candidate.slug === slug);
            const entry = model && modelExclusion(exclusions, instanceId, model);
            return entry === undefined ? null : gt`Ruled out by "${{ entry }}" under Never use`;
          }}
          onInstanceModelChange={(instanceId, model) =>
            replace({ kind: "model", selection: createModelSelection(instanceId, model) })
          }
        />
        {automatic ? (
          <AutomaticEffort
            effort={automatic.effort}
            label={gt`Reasoning for ${{ seat: name }}`}
            disabled={disabled}
            onChange={(effort) =>
              replace(effort === undefined ? { kind: "auto" } : { kind: "auto", effort })
            }
          />
        ) : selection && entry && seat.kind === "model" && seat.problem === undefined ? (
          <div className="order-last w-full empty:hidden @min-[32rem]/settings-row:order-none @min-[32rem]/settings-row:w-auto">
            <TraitsPicker
              provider={entry.driverKind}
              instanceId={entry.instanceId}
              models={entry.models}
              model={selection.model}
              modelOptions={selection.options ?? []}
              allowPromptInjectedEffort={false}
              planModeEnabled={false}
              disabled={disabled}
              triggerClassName={cn(SETTINGS_PICKER_TRIGGER_CLASSNAME, "max-w-32 sm:max-w-32")}
              onModelOptionsChange={(options) =>
                replace({
                  kind: "model",
                  selection: createModelSelection(selection.instanceId, selection.model, options),
                })
              }
            />
          </div>
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={gt`Change ${{ seat: name }}`}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              disabled={current?.kind === "inherit"}
              onClick={() => replace({ kind: "inherit" })}
            >
              <T>Use the thread's model</T>
            </MenuItem>
            <MenuItem disabled={automatic !== null} onClick={() => replace({ kind: "auto" })}>
              <T>Choose automatically</T>
            </MenuItem>
            {draft.length > 1 ? (
              <>
                <MenuItem
                  disabled={index === 0}
                  onClick={() => onChange(moveSeat(draft, index, index - 1))}
                >
                  <T>Move up</T>
                </MenuItem>
                <MenuItem
                  disabled={last}
                  onClick={() => onChange(moveSeat(draft, index, index + 1))}
                >
                  <T>Move down</T>
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  onClick={() => onChange(draft.filter((_, position) => position !== index))}
                >
                  <T context="verb, removes a model from a list">Remove</T>
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
        <Button
          size="icon-sm"
          variant="ghost-muted"
          className={last ? undefined : "invisible"}
          disabled={disabled || full || !last}
          aria-label={gt`Add a model to ${{ role: role.role.title }}`}
          title={
            full ? gt`A role can have up to ${{ count: MAX_MODEL_ROLE_SEATS }} models` : undefined
          }
          onClick={() => onChange([...draft, { kind: "inherit" }])}
        >
          <PlusIcon />
        </Button>
      </div>
      {seat.kind !== "inherit" && seat.problem !== undefined ? (
        <SeatProblem
          problem={seat.problem}
          provider={entry?.displayName ?? selection?.instanceId ?? ""}
          model={
            selection
              ? modelName(selection.instanceId, selection.model)
              : seat.kind === "unavailable"
                ? seat.wanted
                : ""
          }
          role={role}
          index={index}
          entries={entries}
          modelName={modelName}
        />
      ) : null}
    </li>
  );
}

function SeatProblem({
  problem,
  provider,
  model,
  role,
  index,
  entries,
  modelName,
}: {
  readonly problem: ModelRoleSeatProblem;
  readonly provider: string;
  readonly model: string;
  readonly role: ResolvedModelRole;
  readonly index: number;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelName: (instanceId: string, slug: string) => string;
}) {
  const gt = useGT();
  const reason = {
    "provider-missing": gt`The provider for this model was removed.`,
    "provider-off": gt`${{ provider }} is turned off.`,
    "provider-not-installed": gt`${{ provider }} is not installed.`,
    "provider-signed-out": gt`${{ provider }} is signed out.`,
    "provider-failing": gt`${{ provider }} is not working right now.`,
    "model-missing": gt`${{ provider }} no longer offers this model.`,
    "options-changed": gt`${{ model }} no longer has the options you saved. Choose it again.`,
    "default-not-offered": gt`None of your providers offer ${{ model }}.`,
    excluded: gt`Never use rules out ${{ model }}.`,
    "no-other-maker": gt`You have no model from another maker for this seat.`,
    "default-not-usable": gt`No provider you can use now runs ${{ model }}.`,
  }[problem];
  const pick = pickModelRoleSeat(role, index + 1);
  const target = pick.type === "picked" ? pick.target : undefined;
  const instead =
    target?.kind === "model"
      ? gt`T3 Code uses ${{
          model: modelName(target.selection.instanceId, target.selection.model),
        }} on ${{
          provider:
            entries.find(({ instanceId }) => instanceId === target.selection.instanceId)
              ?.displayName ?? target.selection.instanceId,
        }} instead.`
      : gt`T3 Code uses the thread's model instead.`;
  return (
    <p className="text-pretty text-xs text-warning">
      {reason} {instead}
    </p>
  );
}

/** A reasoning level for whichever model fills the seat, so the model's own control can't be used. */
function AutomaticEffort({
  effort,
  label,
  disabled,
  onChange,
}: {
  readonly effort: ModelRoleEffort | undefined;
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: (effort: ModelRoleEffort | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const name = (level: ModelRoleEffort | undefined) =>
    level === undefined
      ? gt({ context: "reasoning level of the model itself" })`Default`
      : m(EFFORT_LABELS[level]);
  return (
    <div className="order-last w-full @min-[32rem]/settings-row:order-none @min-[32rem]/settings-row:w-auto">
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              aria-label={`${label}: ${name(effort)}`}
            />
          }
        >
          <GaugeIcon />
          {name(effort)}
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuRadioGroup value={effort ?? "default"}>
            {[undefined, ...MODEL_ROLE_EFFORTS].map((level) => (
              <MenuRadioItem
                key={level ?? "default"}
                value={level ?? "default"}
                closeOnClick
                onClick={() => onChange(level)}
              >
                {name(level)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** Models the server never runs this plugin's roles on, unlike the rules agents only read. */
function PluginModelExclusions({
  value,
  providers,
  onSave,
}: {
  readonly value: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onSave: (entries: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const locked =
    useSettingsControlLock({ serverScoped: true, managedPaths: EXCLUSION_PATHS }).reason !==
    undefined;
  const names = [
    ...new Set(
      providers
        .filter(({ enabled }) => enabled)
        .flatMap(({ instanceId, models }) =>
          models.flatMap((model) =>
            modelExclusion(value, instanceId, model) === undefined ? [] : [model.name],
          ),
        ),
    ),
  ];
  const more = names.length - MAX_SHOWN_EXCLUSIONS;
  const shown = names.slice(0, MAX_SHOWN_EXCLUSIONS).join(", ");
  return (
    <SettingsRow
      serverScoped
      managedPaths={EXCLUSION_PATHS}
      className="wrap-anywhere"
      title={gt`Never use`}
      description={gt`T3 Code enforces this list: it never picks a matching model for a role, even one you chose above. Roles that use the thread's model still follow the thread. Write one entry per line. An entry matches part of a model's name, its ID or its provider's ID.`}
      status={
        value.length === 0
          ? undefined
          : names.length === 0
            ? gt`Matches none of your models now.`
            : more > 0
              ? gt`Rules out now: ${{ models: shown }} and ${{ count: more }} more`
              : gt`Rules out now: ${{ models: shown }}`
      }
    >
      <div className="mt-3 max-w-2xl pb-3">
        <Textarea
          dir="auto"
          rows={3}
          defaultValue={value.join("\n")}
          disabled={locked}
          spellCheck={false}
          aria-label={gt`Never use`}
          onBlur={(event) => {
            const entries = parseExclusions(event.target.value);
            if (!Equal.equals(entries, value)) onSave(entries);
          }}
        />
      </div>
    </SettingsRow>
  );
}

function PluginModelRules({
  value,
  onSave,
}: {
  readonly value: string;
  readonly onSave: (rules: string) => void;
}) {
  const gt = useGT();
  const locked =
    useSettingsControlLock({ serverScoped: true, managedPaths: RULES_PATHS }).reason !== undefined;
  return (
    <SettingsRow
      serverScoped
      managedPaths={RULES_PATHS}
      title={gt`Your rules`}
      description={gt`Advice for agents when they suggest models for this plugin. T3 Code does not enforce it. To rule out a model, use Never use.`}
    >
      <div className="mt-3 max-w-2xl pb-3">
        <Textarea
          dir="auto"
          rows={3}
          maxLength={MAX_RULES_LENGTH}
          defaultValue={value}
          disabled={locked}
          aria-label={gt`Your rules`}
          placeholder={gt`For example: keep reviews on two different makers, and use cheaper models for small jobs.`}
          onBlur={(event) => {
            const rules = event.target.value.trim();
            if (rules !== value) onSave(rules);
          }}
        />
      </div>
    </SettingsRow>
  );
}
