import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  PluginRegistryError,
  type PluginRegistryItem,
  type PluginSetEnabledInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { usePluginRegistryEnvironments } from "./usePluginRegistryEnvironments";

const isPluginRegistryError = Schema.is(PluginRegistryError);

export function PluginRegistrySettings() {
  const setting = useSearchableSetting();
  const { scope, environments } = useSettingsScope();
  const available = usePluginRegistryEnvironments(environments);
  if (available.length === 0 || (scope.kind !== "environment" && scope.kind !== "all")) return null;

  return (
    <SettingsSection {...setting("plugins")} variant="plain">
      {available.map((environment) => (
        <EnvironmentPlugins
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={settingsScopeEnvironmentLabel(environment, environments)}
        />
      ))}
    </SettingsSection>
  );
}

function EnvironmentPlugins({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const canChange = useAtomValue(serverEnvironment.setPluginEnabled.permissionAtom(environmentId));
  const list = useAtomCommand(serverEnvironment.listPlugins);
  const setEnabled = useAtomCommand(serverEnvironment.setPluginEnabled);
  const [plugins, setPlugins] = useState<readonly PluginRegistryItem[] | null>(null);
  const [pending, setPending] = useState<"list" | PluginSetEnabledInput | null>(null);
  const [confirm, setConfirm] = useState<PluginRegistryItem | null>(null);
  const [failure, setFailure] = useState<"list" | "save" | "conflict" | null>(null);

  async function request(input?: PluginSetEnabledInput) {
    if (pending !== null) return;
    setPending(input ?? "list");
    setFailure(null);
    const result = input
      ? await setEnabled({ environmentId, input })
      : await list({ environmentId, input: {} });
    setPending(null);
    if (result._tag === "Success") {
      setPlugins(result.value.plugins);
    } else {
      const error = squashAtomCommandFailure(result);
      setFailure(
        isPluginRegistryError(error) && error.reason === "conflict"
          ? "conflict"
          : input
            ? "save"
            : "list",
      );
    }
  }

  const errors = {
    list: gt`Couldn’t load plugins. Try again.`,
    save: gt`Couldn’t save this change. Refresh the list and try again.`,
    conflict: gt`The plugin list changed. Refresh it before trying again.`,
  };
  const statuses = {
    active: gt`Active`,
    disabled: gt`Disabled`,
    "pending-enable": gt`Will enable after restart`,
    "pending-disable": gt`Will disable after restart`,
    unavailable: gt`Failed to load`,
  };
  const disabled = !canChange || pending !== null || failure !== null;
  return (
    <SettingsGroup role="group" aria-label={label}>
      <SettingsRow
        title={<bdi className="wrap-anywhere">{label}</bdi>}
        description={
          plugins?.length === 0
            ? gt`No plugins available.`
            : plugins && gt`To apply changes, restart the server and reload T3 Code.`
        }
        status={
          failure && (
            <span role="alert" className="text-destructive-foreground">
              {errors[failure]}
            </span>
          )
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={pending !== null}
            onClick={() => void request()}
          >
            {pending === "list" && <Spinner size="sm" />}
            {plugins ? gt`Refresh` : failure ? gt`Retry` : gt`View plugins`}
          </Button>
        }
      />
      {plugins?.map((plugin) => {
        const { pluginId, releaseId, status } = plugin;
        const saving = pending !== null && pending !== "list" && pending.pluginId === pluginId;
        return (
          <SettingsRow
            key={pluginId}
            title={<bdi className="wrap-anywhere">{plugin.name}</bdi>}
            description={<span className="wrap-anywhere">{plugin.description}</span>}
            status={
              <div className="flex flex-wrap items-center gap-2">
                <bdi className="wrap-anywhere">
                  {plugin.source} · {releaseId}
                </bdi>
                {plugin.enabledByDefault && (
                  <Badge variant="secondary">
                    <T>Enabled by default</T>
                  </Badge>
                )}
                <span
                  role="status"
                  className={
                    !saving && status === "unavailable" ? "text-destructive-foreground" : undefined
                  }
                >
                  {saving ? gt`Saving…` : statuses[status]}
                </span>
              </div>
            }
            control={
              <>
                {status === "unavailable" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => setConfirm(plugin)}
                  >
                    <T>Retry</T>
                  </Button>
                )}
                <Switch
                  aria-label={plugin.name}
                  disabled={disabled}
                  checked={status !== "disabled" && status !== "pending-disable"}
                  onCheckedChange={(enabled) => {
                    if (enabled) setConfirm(plugin);
                    else void request({ pluginId, releaseId, sha256: plugin.sha256, enabled });
                  }}
                />
              </>
            }
          />
        );
      })}
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        {confirm && (
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>{gt`Install and enable ${{ name: confirm.name }}?`}</AlertDialogTitle>
              <bdi className="text-xs text-muted-foreground wrap-anywhere">
                {confirm.pluginId} · {confirm.releaseId}
              </bdi>
              <AlertDialogDescription>
                {gt`Code from ${{ source: confirm.source }} will run with T3 Code’s permissions on ${{ environment: label }}. Only install plugins from publishers you trust.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                disabled={disabled}
                onClick={() => {
                  setConfirm(null);
                  void request({
                    pluginId: confirm.pluginId,
                    releaseId: confirm.releaseId,
                    sha256: confirm.sha256,
                    enabled: true,
                  });
                }}
              >
                <T>Install and enable</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        )}
      </AlertDialog>
    </SettingsGroup>
  );
}
