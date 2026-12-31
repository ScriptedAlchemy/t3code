import { useAtomValue } from "@effect/atom-react";
import {
  type EndpointCheck,
  isHttpEndpoint,
  TELEMETRY_COPY,
  TELEMETRY_SIGNALS,
  telemetryCannotEdit,
  telemetryDisabledFrom,
  telemetryEndpointStatus,
  telemetryExportPatch,
  telemetryOverride,
  telemetryRunning,
  telemetryRunningFrom,
  type TelemetrySignalKey,
  type TelemetryUrls,
} from "@t3tools/client-runtime/telemetry-export";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { Fragment, useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";

const urls = (saved: Partial<Record<TelemetrySignalKey, string>> | undefined): TelemetryUrls => ({
  otlpTracesUrl: saved?.otlpTracesUrl ?? "",
  otlpMetricsUrl: saved?.otlpMetricsUrl ?? "",
  otlpLogsUrl: saved?.otlpLogsUrl ?? "",
});

/**
 * One environment's OpenTelemetry export, as web's diagnostics set it: the OTLP endpoints it sends
 * traces, metrics and logs to. A native control, since it sends the environment's data elsewhere:
 * a save checks this connection's access when pressed and changes only what the user changed,
 * while the environment still holds the value the form started from.
 */
export function TelemetryExport(props: {
  readonly environmentId: string | null;
  readonly label: string;
}) {
  if (props.environmentId === null) return null;
  return (
    <TelemetryExportForm
      key={props.environmentId}
      environmentId={EnvironmentId.make(props.environmentId)}
      label={props.label}
    />
  );
}

function TelemetryExportForm(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const config = useAtomValue(configAtom);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const checkable = useAtomValue(serverEnvironment.checkOtlpEndpoint.permissionAtom(environmentId));
  const canEdit = allowed && writable;
  const canCheck = checkable && config?.environment.capabilities.otlpEndpointCheck === true;
  const saved = urls(config?.settings.observability);
  const running = config?.observability;
  // What the environment held when the form opened, which a save must still find there.
  const [opened, setOpened] = useState(saved);
  const [draft, setDraft] = useState<Partial<Record<TelemetrySignalKey, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<TelemetrySignalKey, EndpointCheck>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  if (!config) return null;
  const values: TelemetryUrls = { ...opened, ...draft };
  const changed = TELEMETRY_SIGNALS.some(({ key }) => values[key].trim() !== opened[key]);

  const check = async (
    key: TelemetrySignalKey,
    signal: (typeof TELEMETRY_SIGNALS)[number]["signal"],
    url: string,
  ) => {
    if (!isHttpEndpoint(url)) return;
    const attempt: EndpointCheck = { url, result: null };
    setChecks((previous) => ({ ...previous, [key]: attempt }));
    const response = await runAtomCommand(appAtomRegistry, serverEnvironment.checkOtlpEndpoint, {
      environmentId,
      input: { signal, url },
    });
    setChecks((previous) => {
      if (previous[key] !== attempt) return previous;
      const next = { ...previous };
      if (response._tag === "Success") next[key] = { url, result: response.value };
      else delete next[key];
      return next;
    });
  };

  const save = async () => {
    if (
      saving ||
      !appAtomRegistry.get(permission) ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    )
      return;
    const live = urls(appAtomRegistry.get(configAtom)?.settings.observability);
    const patch = telemetryExportPatch(opened, live, values);
    if (patch === null) {
      // Another client saved meanwhile: start from what the environment holds now.
      setOpened(live);
      return;
    }
    setSaving(true);
    setMessage(undefined);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch },
    });
    setSaving(false);
    if (result._tag !== "Success") return;
    setOpened({ ...live, ...patch.observability });
    setDraft({});
    setMessage(m(TELEMETRY_COPY.saved));
  };

  return (
    <SettingsSectionViews sectionId="telemetry-export" environmentId={environmentId}>
      <SettingsSection
        title={m(TELEMETRY_COPY.title)}
        footer={message ?? m(TELEMETRY_COPY.intro)}
        {...(!canEdit ? { problem: m(telemetryCannotEdit(props.label)) } : {})}
      >
        {TELEMETRY_SIGNALS.map((descriptor) => {
          const { key, label, signal } = descriptor;
          const override = telemetryOverride(running, descriptor);
          const url = override?.url ?? values[key].trim();
          const status = canCheck ? telemetryEndpointStatus(url, checks[key]) : null;
          const statusText = override
            ? [m(override.label), ...(status ? [m(status.label)] : [])].join(" · ")
            : status
              ? m(status.label)
              : undefined;
          const runningUrl = running?.[key];
          const runningText = override?.variable
            ? m(
                runningUrl
                  ? telemetryRunningFrom(runningUrl, override.variable)
                  : telemetryDisabledFrom(override.variable),
              )
            : saved[key] !== (runningUrl ?? "")
              ? m(runningUrl ? telemetryRunning(runningUrl) : TELEMETRY_COPY.disabled)
              : undefined;
          const typed = values[key].trim();
          return (
            <Fragment key={key}>
              <ListInputRow
                label={m(label)}
                keyboard="url"
                placeholder={`http://localhost:4318/v1/${signal}`}
                value={values[key]}
                disabled={saving || !canEdit}
                onChangeText={(value) => {
                  setDraft((previous) => {
                    const next = { ...previous, [key]: value };
                    if (value.trim() === opened[key]) delete next[key];
                    return next;
                  });
                  setMessage(undefined);
                }}
              />
              {statusText || runningText || (typed !== "" && !isHttpEndpoint(typed)) ? (
                <ListRowLayout
                  label={statusText ?? m(label)}
                  {...(typed !== "" && !isHttpEndpoint(typed)
                    ? { problem: m(TELEMETRY_COPY.invalid) }
                    : runningText
                      ? { description: runningText }
                      : {})}
                />
              ) : null}
              {canCheck ? (
                <ListActionRow
                  label={m(TELEMETRY_COPY.test)}
                  disabled={
                    !isHttpEndpoint(url) ||
                    (checks[key]?.url === url && checks[key].result === null)
                  }
                  onPress={() => void check(key, signal, url)}
                />
              ) : null}
            </Fragment>
          );
        })}
        <ListActionRow
          label={m(saving ? TELEMETRY_COPY.saving : TELEMETRY_COPY.save)}
          disabled={!changed || saving || !canEdit}
          loading={saving}
          onPress={() => void save()}
        />
        <ListActionRow
          label={m(TELEMETRY_COPY.discard)}
          disabled={!changed || saving || !canEdit}
          onPress={() => {
            setDraft({});
            setMessage(undefined);
          }}
        />
      </SettingsSection>
    </SettingsSectionViews>
  );
}
