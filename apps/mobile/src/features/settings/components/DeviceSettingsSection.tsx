import {
  configureDeviceSettings,
  deviceConfigureInput,
  deviceHostUpdates,
  deviceSettingsControls,
  type DeviceSettingsPending,
  type DeviceSettingsTarget,
  type DeviceTool,
} from "@t3tools/client-runtime/state/device-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { deviceEnvironment } from "../../../state/device";
import { useEnvironmentQuery } from "../../../state/query";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/**
 * Web's Devices section: the device hub and agent device access, with the local tools' versions
 * and hosts that are starting or failed. Changes go to every environment the page edits, each only
 * with its settings write grant; a project changes only its own agent access.
 */
export function DeviceSettingsSection(props: {
  /** The environment whose device state the section shows, as the page's section views bind it. */
  readonly environmentId: string | null;
  readonly targets: ReadonlyArray<DeviceSettingsTarget>;
  readonly projectScope: boolean;
  /** Each switch's value across the page's targets, null when they differ. */
  readonly hubEnabled: boolean | null;
  readonly agentAccessEnabled: boolean | null;
  readonly managed: { readonly hub: boolean; readonly agent: boolean };
  /** A project's own agent access, written as the page writes its other settings. */
  readonly writeProjectAgentAccess: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const environmentId =
    props.environmentId === null ? null : EnvironmentId.make(props.environmentId);
  const state = useEnvironmentQuery(
    environmentId === null ? null : deviceEnvironment.state({ environmentId, input: {} }),
  ).data;
  const configure = useAtomCommand(deviceEnvironment.configure, { reportFailure: false });
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const [pending, setPending] = useState<DeviceSettingsPending>(null);
  const selected =
    props.targets.find((target) => target.environmentId === props.environmentId) ?? null;
  const controls = deviceSettingsControls({
    selected,
    targets: props.targets,
    projectScope: props.projectScope,
    state: state ?? null,
    pending,
    managed: props.managed,
  });

  const change = async (kind: "hub" | "agent", value: boolean) => {
    if (kind === "agent" && props.projectScope) {
      props.writeProjectAgentAccess(value);
      return;
    }
    if (
      selected === null ||
      !readEnvironmentScope(selected.environmentId as EnvironmentId, AuthSettingsWriteScope)
    )
      return;
    setPending(kind);
    const failed = await configureDeviceSettings(
      props.targets,
      deviceConfigureInput(kind === "hub" ? { hub: value } : { agent: value }),
      {
        canWrite: (id) => readEnvironmentScope(EnvironmentId.make(id), AuthSettingsWriteScope),
        configure: async (id, input) =>
          (await configure({ environmentId: EnvironmentId.make(id), input }))._tag === "Success",
      },
    );
    setPending(null);
    if (failed.length > 0)
      Dialog.alert(
        gt`Device settings not saved on all environments`,
        gt`Could not update ${{ environments: failed.join(", ") }}.`,
      );
  };
  const runList = async (
    kind: DeviceSettingsPending,
    input: Parameters<typeof list>[0]["input"],
  ) => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope))
      return;
    setPending(kind);
    const result = await list({ environmentId, input });
    setPending(null);
    if (result._tag === "Failure")
      Dialog.alert(
        gt`Device tools`,
        gt`Could not reach this environment's device tools. Try again.`,
      );
  };

  const versionText = (tool: DeviceTool) => {
    const status = controls.tools[tool].status;
    if (!status.checked) return gt`Version unknown`;
    return status.version === null ? gt`Not installed` : `v${status.version}`;
  };
  const toolRows = (tool: DeviceTool, label: string) => {
    const action = controls.tools[tool];
    const updating = pending === `update-${tool}`;
    return (
      <>
        {action.status.checked && action.status.needsUpdate && state?.supportsToolUpdate ? (
          <ListActionRow
            icon="arrow.down.circle"
            label={gt`Update ${{ tool: label }}`}
            description={gt`Required ${{ version: action.status.required }}`}
            disabled={!action.canUpdate}
            loading={updating}
            onPress={() => void runList(`update-${tool}`, { updateTool: tool })}
          />
        ) : null}
      </>
    );
  };

  return (
    <SettingsSection title={gt`Devices`}>
      <SettingsSwitchRow
        icon="iphone"
        label={gt`Device hub`}
        subtitle={gt`Open simulators and emulators in the Device panel. Hub: ${{ version: versionText("hub") }}`}
        value={props.hubEnabled}
        disabled={controls.hub.disabled}
        onValueChange={(value) => void change("hub", value)}
      />
      {toolRows("hub", gt`Device hub`)}
      <SettingsSwitchRow
        icon="checkmark.shield"
        label={gt`Agent device access`}
        subtitle={gt`New agent sessions can open and drive these devices. agent-device: ${{ version: versionText("agent") }}`}
        value={props.agentAccessEnabled}
        disabled={controls.agent.disabled}
        onValueChange={(value) => void change("agent", value)}
      />
      {toolRows("agent", gt`Agent device`)}
      {state?.supportsToolInspection ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Check versions`}
          disabled={!controls.tools.hub.canCheck}
          loading={pending === "check"}
          onPress={() => void runList("check", { inspectOnly: true })}
        />
      ) : null}
      {deviceHostUpdates(state ?? null).map((host) => (
        <ListActionRow
          key={host.hostId}
          icon={host.status === "failed" ? "exclamationmark.triangle" : "arrow.clockwise"}
          label={host.label}
          {...(host.status === "failed"
            ? {
                problem:
                  host.detail ??
                  gt`Device support could not start. Check the host connection and network access, then retry. Your device settings are saved.`,
              }
            : {
                description:
                  host.detail ??
                  (host.status === "installing"
                    ? gt`Installing device tools…`
                    : gt`Starting device tools…`),
              })}
          disabled={!host.canRetry || pending !== null}
          loading={pending === `retry:${host.hostId}`}
          onPress={() => void runList(`retry:${host.hostId}`, { retryHostId: host.hostId })}
        />
      ))}
    </SettingsSection>
  );
}
