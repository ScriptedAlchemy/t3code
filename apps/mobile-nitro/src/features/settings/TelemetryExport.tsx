import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
  type TelemetrySignal,
  type TelemetrySignalKey,
  type TelemetryUrls,
} from "@t3tools/client-runtime/telemetry-export";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Fragment, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow, StatusRow } from "./controls.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const urls = (saved: Partial<Record<TelemetrySignalKey, string>> | undefined): TelemetryUrls => ({
  otlpTracesUrl: saved?.otlpTracesUrl ?? "",
  otlpMetricsUrl: saved?.otlpMetricsUrl ?? "",
  otlpLogsUrl: saved?.otlpLogsUrl ?? "",
});

/**
 * apps/mobile's TelemetryExport: one environment's OTLP endpoints, saved with a native control that
 * checks access when pressed and changes only what the user changed, while the environment holds
 * the value the form started from.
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
  const [opened, setOpened] = useState(saved);
  // Nitro text fields are uncontrolled: a new generation replaces their text after a save.
  const [generation, setGeneration] = useState(0);
  const [draft, setDraft] = useState<Partial<Record<TelemetrySignalKey, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<TelemetrySignalKey, EndpointCheck>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string>();
  if (!config) return null;
  const values: TelemetryUrls = { ...opened, ...draft };
  const changed = TELEMETRY_SIGNALS.some(({ key }) => values[key].trim() !== opened[key]);

  const check = async (key: TelemetrySignalKey, signal: TelemetrySignal["signal"], url: string) => {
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
    setGeneration((value) => value + 1);
    setMessage(m(TELEMETRY_COPY.saved));
  };

  return (
    <SettingsSectionViews sectionId="telemetry-export" environmentId={environmentId}>
      <GroupedSection
        key="telemetry-export"
        title={m(TELEMETRY_COPY.title)}
        footer={message ?? m(TELEMETRY_COPY.intro)}
        problem={canEdit ? undefined : m(telemetryCannotEdit(props.label))}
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
          const invalid = typed !== "" && !isHttpEndpoint(typed);
          return (
            <Fragment key={key}>
              <FieldRow
                key={`${key}:${generation}`}
                label={m(label)}
                verbatim
                placeholder={`http://localhost:4318/v1/${signal}`}
                defaultValue={values[key]}
                disabled={saving || !canEdit}
                onChange={(value) => {
                  setDraft((previous) => {
                    const next = { ...previous, [key]: value };
                    if (value.trim() === opened[key]) delete next[key];
                    return next;
                  });
                  setMessage(undefined);
                }}
              />
              {statusText || runningText || invalid ? (
                <StatusRow
                  key={`${key}:status`}
                  title={statusText ?? m(label)}
                  {...(invalid
                    ? { line: m(TELEMETRY_COPY.invalid), lineTone: "danger" as const }
                    : runningText
                      ? { line: runningText }
                      : {})}
                  {...(status?.tone === "bad" ? { tone: "danger" as const } : {})}
                />
              ) : null}
              {canCheck ? (
                <ActionRow
                  key={`${key}:test`}
                  icon="checkmark.circle"
                  title={m(TELEMETRY_COPY.test)}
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
        <ActionRow
          key="save"
          icon="square.and.arrow.down"
          title={m(TELEMETRY_COPY.save)}
          busyTitle={m(TELEMETRY_COPY.saving)}
          busy={saving}
          disabled={!changed || !canEdit}
          onPress={() => void save()}
        />
        <ActionRow
          key="discard"
          icon="arrow.uturn.backward"
          title={m(TELEMETRY_COPY.discard)}
          disabled={!changed || saving || !canEdit}
          onPress={() => {
            setDraft({});
            setGeneration((value) => value + 1);
            setMessage(undefined);
          }}
        />
      </GroupedSection>
    </SettingsSectionViews>
  );
}
