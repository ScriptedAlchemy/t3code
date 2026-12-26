import {
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
  providerEnvironmentWithoutNames,
} from "@t3tools/client-runtime/provider-environment-variables";
import {
  type managedInstanceLocks,
  readCodexSetupMode,
  withProviderEnvironment,
} from "@t3tools/client-runtime/provider-instance-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderPreparationVariable,
  PROVIDER_PREPARATION_ENV,
  readProviderPreparationSelection,
  withProviderPreparationSelection,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ProviderClientDefinition,
  ProviderEnvironmentField,
} from "@t3tools/provider-core/client";
import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { PluginDetailsLink } from "./PluginsLink";
import { readProviderEnvironmentVariable } from "./ProviderEnvironmentSection";
import { ClearFieldButton, WIDE_SETTINGS_CONTROL_CLASSNAME } from "./ProviderSettingsForm";
import { type SecretSource, SecretSourceInput } from "./SecretSourceInput";
import { SettingsRow } from "./settingsLayout";

type InstanceLocks = ReturnType<typeof managedInstanceLocks>;

/** The connection a provider uses in place of its own sign-in, and what that decides. */
export function readProviderPreparation({
  instance,
  definition,
  provider,
  enabled,
  locks,
}: {
  readonly instance: ProviderInstanceConfig;
  readonly definition: ProviderClientDefinition | undefined;
  readonly provider: ServerProvider | undefined;
  readonly enabled: boolean;
  readonly locks: InstanceLocks;
}) {
  const selection = readProviderPreparationSelection(instance.environment);
  const selected = selection !== undefined;
  const unavailable = provider?.availability === "unavailable";
  const catalog = provider?.preparationCatalog;
  const preparedCatalog = catalog?.selection === selection ? catalog : undefined;
  const preparations = definition?.preparations ?? [];
  const allowed =
    !locks?.wholeEnvironment &&
    !locks?.environmentNames.has(PROVIDER_PREPARATION_ENV) &&
    (instance.driver !== "codex" || readCodexSetupMode(instance.config) !== "managed");
  const choices = (allowed ? preparations : []).flatMap((option) =>
    option.presets === undefined
      ? [{ option, value: option.pluginId, label: option.label }]
      : option.presets.map(({ id, label }) => ({
          option,
          value: option.pluginId + "#" + id,
          label: option.label + " · " + label,
        })),
  );
  const choice = choices.find(({ value }) => value === selection);
  const fields = [
    ...(definition?.environmentFields ?? []),
    // A stored secret stays with the other variables, where it can be replaced or removed.
    ...(choice?.option.environmentFields ?? []).filter(
      (field) =>
        !instance.environment?.some(
          (variable) =>
            variable.name === field.name && (variable.sensitive || variable.valueRedacted),
        ),
    ),
  ];
  return {
    selected,
    selectedId: typeof selection === "string" ? selection : undefined,
    unavailable,
    preparedCatalog,
    choices,
    choice,
    emptyDescription: preparations.find((option) => option.presets?.length === 0)?.emptyDescription,
    fields,
    showSelector: selected || (allowed && preparations.length > 0),
    /** The connection's own list replaces the models saved for the direct account. */
    ownsModels:
      catalog !== undefined || (selected && (!enabled || unavailable || provider === undefined)),
    variableNames: new Set([
      PROVIDER_PREPARATION_ENV,
      ...fields.map((field) => field.name),
      ...(instance.environment ?? []).flatMap(({ name }) =>
        isProviderPreparationVariable(name) ? [name] : [],
      ),
    ]),
  };
}

export function ProviderPreparationRows({
  environmentId,
  instance,
  idPrefix,
  provider,
  enabled,
  preparation,
  locks,
  secretSources,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: ProviderInstanceConfig;
  readonly idPrefix: string;
  readonly provider: ServerProvider | undefined;
  readonly enabled: boolean;
  readonly preparation: ReturnType<typeof readProviderPreparation>;
  readonly locks: InstanceLocks;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const { selected, selectedId, unavailable, preparedCatalog, choices, choice, fields } =
    preparation;
  const label = gt({ context: "how a provider account connects" })`Connection`;
  const direct = gt({ context: "provider preparation" })`Direct`;
  const missing = selected && !choice;
  const pluginId = choice?.option.pluginId ?? selectedId?.split("#")[0];
  const updateField = (environment: ReturnType<typeof nextProviderEnvironmentWithFieldValue>) =>
    void onUpdate(withProviderEnvironment(instance, environment));

  return (
    <>
      {preparation.showSelector ? (
        <SettingsRow
          id="provider-preparation"
          title={label}
          description={
            selected && unavailable
              ? provider?.unavailableReason
              : missing
                ? gt`Choose an available connection or return to Direct.`
                : choice
                  ? choice.option.description
                  : choices.length === 0
                    ? preparation.emptyDescription
                    : gt`Choose a plugin's connection, or keep Direct to use this account's own sign-in.`
          }
          status={
            <>
              {missing && selectedId?.includes("/")
                ? selectedId
                : enabled && !unavailable && preparedCatalog
                  ? gt`Using address ${{ number: preparedCatalog.endpoint }}. Models: ${{ count: preparedCatalog.modelCount }}`
                  : undefined}
              {pluginId ? (
                <PluginDetailsLink environmentId={environmentId} pluginId={pluginId}>
                  {gt`${{ plugin: choice?.option.label ?? pluginId }} plugin settings`}
                </PluginDetailsLink>
              ) : null}
            </>
          }
          control={
            <Select
              disabled={!selected && choices.length === 0}
              value={missing ? "unavailable" : (selectedId ?? "")}
              onValueChange={(next) => {
                if (next === null || next === "unavailable") return;
                void onUpdate(
                  withProviderPreparationSelection(instance, next === "" ? undefined : next),
                );
              }}
            >
              <SelectTrigger size="sm" aria-label={label}>
                <SelectValue>{missing ? gt`Unavailable` : (choice?.label ?? direct)}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value="">{direct}</SelectItem>
                {missing ? (
                  <SelectItem value="unavailable" disabled>{gt`Unavailable`}</SelectItem>
                ) : null}
                {choices.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      {fields.map((field) => (
        <ProviderEnvironmentFieldRow
          key={field.name}
          field={field}
          variable={readProviderEnvironmentVariable(instance.environment, field.name)}
          inputId={`${idPrefix}-environment-${field.name}`}
          managedReason={
            locks?.wholeEnvironment || locks?.environmentNames.has(field.name)
              ? locks.reason
              : undefined
          }
          secretSources={secretSources}
          environmentId={environmentId}
          onCommit={(value) =>
            updateField(
              nextProviderEnvironmentWithFieldValue(
                instance.environment,
                field,
                value,
                field.sensitive,
              ),
            )
          }
          onSecretChange={(secret) =>
            updateField(nextProviderEnvironmentWithFieldSecret(instance.environment, field, secret))
          }
          onRemove={() =>
            updateField(
              providerEnvironmentWithoutNames(instance.environment, new Set([field.name])),
            )
          }
        />
      ))}
    </>
  );
}

function ProviderEnvironmentFieldRow({
  field,
  variable,
  inputId,
  managedReason,
  secretSources,
  environmentId,
  onCommit,
  onSecretChange,
  onRemove,
}: {
  readonly field: ProviderEnvironmentField;
  readonly variable: ReturnType<typeof readProviderEnvironmentVariable>;
  readonly inputId: string;
  readonly managedReason: string | undefined;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly environmentId: EnvironmentId;
  readonly onCommit: (value: string) => void;
  readonly onSecretChange: (
    secret: Parameters<typeof nextProviderEnvironmentWithFieldSecret>[2],
  ) => void;
  readonly onRemove: () => void;
}) {
  const value = variable?.valueRedacted ? "" : (variable?.value ?? "");
  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{field.label}</label>}
      description={field.description}
      managed={managedReason}
      control={
        <div className={`flex items-start gap-2 ${WIDE_SETTINGS_CONTROL_CLASSNAME}`}>
          {field.sensitive === false ? (
            <DraftInput
              dir="ltr"
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              autoComplete="off"
              value={typeof value === "string" ? value : ""}
              onCommit={onCommit}
              placeholder={field.placeholder}
              spellCheck={false}
            />
          ) : (
            <SecretSourceInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              value={value}
              onCommit={onCommit}
              placeholder={field.placeholder}
              configured={variable?.valueRedacted === true}
              spellCheck={false}
              aria-label={field.label}
              sources={secretSources}
              environmentId={environmentId}
              onSecretChange={onSecretChange}
            />
          )}
          {variable ? <ClearFieldButton field={field.label} onClick={onRemove} /> : null}
        </div>
      }
    />
  );
}
