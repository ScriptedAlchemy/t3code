import { useAtomValue } from "@effect/atom-react";
import { pluginScreenModelOptions } from "@t3tools/client-runtime/pluginCatalog/screens";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginHostControls, PluginGenerationModelPickerProps } from "@t3tools/plugin-api/ui";
import { useId, type ReactNode } from "react";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Label } from "../ui/label";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../../providerInstances";
import { isRuntimeModelDefaultAlias } from "../../providerModels";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

export const pluginControls: PluginHostControls = {
  Switch({ label, detail, checked, onCheckedChange }) {
    const id = useId();
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label htmlFor={id}>{label}</Label>
          {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
        </div>
        <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
      </div>
    );
  },
  GenerationModelPicker({ scope, ...props }) {
    const id = useId();
    const { label, options, value, onValueChange } = props;
    const fallback = (
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id}>{label}</Label>
        <Select
          items={options}
          value={value}
          onValueChange={(next) => next !== null && onValueChange(next)}
        >
          <SelectTrigger id={id} size="sm" className="w-auto min-w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    );
    const models = pluginScreenModelOptions(props);
    if (!models || !scope.environmentId) return fallback;
    return (
      <ScreenModelChoice
        {...props}
        environmentId={EnvironmentId.make(scope.environmentId)}
        projectId={scope.projectId ? ProjectId.make(scope.projectId) : null}
        models={models}
        fallback={fallback}
      />
    );
  },
};

function ScreenModelChoice({
  environmentId,
  projectId,
  label,
  options,
  models,
  value,
  onValueChange,
  fallback,
}: PluginGenerationModelPickerProps & {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly models: NonNullable<ReturnType<typeof pluginScreenModelOptions>>;
  readonly fallback: ReactNode;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  if (!settings) return fallback;
  const offered = (instanceId: ProviderInstanceId, model: string) =>
    models.find((option) => option.instanceId === instanceId && option.model === model);
  const entries = providerInstanceEntriesFor(providers, settings, projectId)
    .filter(
      (entry) =>
        isProviderInstancePickerReady(entry) && isProviderTextGenerationCapable(entry.snapshot),
    )
    .map((entry) => ({
      ...entry,
      models: entry.models.filter(
        (model) =>
          !model.isCustom &&
          model.supportsTextGeneration !== false &&
          !isRuntimeModelDefaultAlias(entry.driverKind, model.slug) &&
          offered(entry.instanceId, model.slug),
      ),
    }))
    .filter((entry) => entry.models.length > 0);
  const first = entries[0];
  if (!first) return fallback;
  const byInstance = new Map(entries.map((entry) => [entry.instanceId, entry.models]));
  if (
    models.some(
      (option) => !byInstance.get(option.instanceId)?.some((model) => model.slug === option.model),
    )
  )
    return fallback;
  const selected = models.find((option) => option.value === value);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Label render={<span />}>{label}</Label>
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={selected?.instanceId ?? first.instanceId}
        model={selected?.model ?? ""}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={byInstance}
        settingLabel={label}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        {...(!selected && {
          triggerLabel: options.find((option) => option.value === "")?.label ?? label,
        })}
        onInstanceModelChange={(instanceId, model) => {
          const option = offered(instanceId, model);
          if (option) onValueChange(option.value);
        }}
      />
    </div>
  );
}
