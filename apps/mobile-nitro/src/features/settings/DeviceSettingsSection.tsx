import { useAtomValue } from "@effect/atom-react";
import {
  configureDeviceSettings,
  deviceConfigureInput,
  deviceHostUpdates,
  deviceSettingsControls,
  type DeviceSettingsPending,
  type DeviceSettingsTarget,
  type DeviceTool,
} from "@t3tools/client-runtime/state/device-settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceListInput } from "@t3tools/contracts/device";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { deviceEnvironment } from "../../state/device.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert } from "../../ui/uikit.ts";
import { ToggleRow } from "./controls.tsx";

const noDeviceStateAtom = Atom.make(AsyncResult.initial<never, never>());

/**
 * apps/mobile's DeviceSettingsSection: web's Devices section, the device hub and agent device
 * access with the local tools' versions and hosts that are starting or failed. Changes go to every
 * environment the page edits, each only with its settings write grant.
 */
export function DeviceSettingsSection(props: {
  readonly environmentId: string | null;
  readonly targets: ReadonlyArray<DeviceSettingsTarget>;
  readonly projectScope: boolean;
  readonly hubEnabled: boolean | null;
  readonly agentAccessEnabled: boolean | null;
  readonly managed: { readonly hub: boolean; readonly agent: boolean };
  readonly writeProjectAgentAccess: (enabled: boolean) => void;
}) {
  const m = useMessages();
  const environmentId =
    props.environmentId === null ? null : EnvironmentId.make(props.environmentId);
  const state = AsyncResult.getOrElse(
    useAtomValue(
      environmentId === null
        ? noDeviceStateAtom
        : deviceEnvironment.state({ environmentId, input: {} }),
    ),
    () => null,
  );
  const [pending, setPending] = useState<DeviceSettingsPending>(null);
  const selected =
    props.targets.find((target) => target.environmentId === props.environmentId) ?? null;
  const controls = deviceSettingsControls({
    selected,
    targets: props.targets,
    projectScope: props.projectScope,
    state,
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
      !readEnvironmentScope(EnvironmentId.make(selected.environmentId), AuthSettingsWriteScope)
    )
      return;
    setPending(kind);
    const failed = await configureDeviceSettings(
      props.targets,
      deviceConfigureInput(kind === "hub" ? { hub: value } : { agent: value }),
      {
        canWrite: (id) => readEnvironmentScope(EnvironmentId.make(id), AuthSettingsWriteScope),
        configure: async (id, input) =>
          (
            await runAtomCommand(
              appAtomRegistry,
              deviceEnvironment.configure,
              { environmentId: EnvironmentId.make(id), input },
              { reportFailure: false },
            )
          )._tag === "Success",
      },
    );
    setPending(null);
    if (failed.length > 0)
      alert(
        m(msg("Device settings not saved on all environments")),
        m(msg`Could not update ${{ environments: failed.join(", ") }}.`),
      );
  };
  const runList = async (kind: DeviceSettingsPending, input: DeviceListInput) => {
    if (environmentId === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope))
      return;
    setPending(kind);
    const result = await runAtomCommand(
      appAtomRegistry,
      deviceEnvironment.list,
      { environmentId, input },
      { reportFailure: false },
    );
    setPending(null);
    if (result._tag === "Failure")
      alert(
        m(msg("Device tools")),
        m(msg("Could not reach this environment's device tools. Try again.")),
      );
  };

  const versionText = (tool: DeviceTool) => {
    const status = controls.tools[tool].status;
    if (!status.checked) return m(msg("Version unknown"));
    return status.version === null ? m(msg("Not installed")) : `v${status.version}`;
  };
  const updateRow = (tool: DeviceTool, label: string) => {
    const action = controls.tools[tool];
    if (!action.status.checked || !action.status.needsUpdate || state?.supportsToolUpdate !== true)
      return null;
    return (
      <GroupedRow
        icon="arrow.down.circle"
        title={
          pending === `update-${tool}` ? m(msg("Updating…")) : m(msg`Update ${{ tool: label }}`)
        }
        subtitle={m(msg`Required ${{ version: action.status.required }}`)}
        disabled={!action.canUpdate}
        onPress={() => void runList(`update-${tool}`, { updateTool: tool })}
      />
    );
  };

  return (
    <GroupedSection title={m(msg("Devices"))}>
      <ToggleRow
        title={m(msg("Device hub"))}
        description={m(
          msg`Open simulators and emulators in the Device panel. Hub: ${{ version: versionText("hub") }}`,
        )}
        value={props.hubEnabled}
        disabled={controls.hub.disabled}
        onChange={(value) => void change("hub", value)}
      />
      {updateRow("hub", m(msg("Device hub")))}
      <ToggleRow
        title={m(msg("Agent device access"))}
        description={m(
          msg`New agent sessions can open and drive these devices. agent-device: ${{ version: versionText("agent") }}`,
        )}
        value={props.agentAccessEnabled}
        disabled={controls.agent.disabled}
        onChange={(value) => void change("agent", value)}
      />
      {updateRow("agent", m(msg("Agent device")))}
      {state?.supportsToolInspection ? (
        <GroupedRow
          icon="arrow.clockwise"
          title={pending === "check" ? m(msg("Checking…")) : m(msg("Check versions"))}
          disabled={!controls.tools.hub.canCheck}
          onPress={() => void runList("check", { inspectOnly: true })}
        />
      ) : null}
      {deviceHostUpdates(state).map((host) => (
        <GroupedRow
          key={host.hostId}
          icon={host.status === "failed" ? "exclamationmark.triangle" : "arrow.clockwise"}
          title={
            pending === `retry:${host.hostId}`
              ? m(msg("Retrying…"))
              : host.canRetry
                ? m(msg`Retry ${{ host: host.label }}`)
                : host.label
          }
          subtitle={
            host.detail ??
            (host.status === "failed"
              ? m(
                  msg(
                    "Device support could not start. Check the host connection and network access, then retry. Your device settings are saved.",
                  ),
                )
              : host.status === "installing"
                ? m(msg("Installing device tools…"))
                : m(msg("Starting device tools…")))
          }
          disabled={!host.canRetry || pending !== null}
          {...(host.canRetry
            ? { onPress: () => void runList(`retry:${host.hostId}`, { retryHostId: host.hostId }) }
            : {})}
        />
      ))}
    </GroupedSection>
  );
}
