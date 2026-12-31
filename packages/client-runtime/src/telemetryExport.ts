import type { OtlpEndpointCheckResult, ServerObservability } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

/** The three OTLP endpoints an environment exports to, in web's order and words. */
export const TELEMETRY_SIGNALS = [
  {
    key: "otlpTracesUrl",
    sourceKey: "otlpTracesSource",
    variableKey: "otlpTracesVariable",
    label: msg("Traces endpoint"),
    signal: "traces",
  },
  {
    key: "otlpMetricsUrl",
    sourceKey: "otlpMetricsSource",
    variableKey: "otlpMetricsVariable",
    label: msg("Metrics endpoint"),
    signal: "metrics",
  },
  {
    key: "otlpLogsUrl",
    sourceKey: "otlpLogsSource",
    variableKey: "otlpLogsVariable",
    label: msg("Logs endpoint"),
    signal: "logs",
  },
] as const;

export type TelemetrySignal = (typeof TELEMETRY_SIGNALS)[number];
export type TelemetrySignalKey = TelemetrySignal["key"];
export type TelemetryUrls = Readonly<Record<TelemetrySignalKey, string>>;

export const TELEMETRY_COPY = {
  title: msg("OpenTelemetry export"),
  intro: msg(
    "Send traces, metrics, and logs to an OTLP HTTP receiver. Restart the server to apply. Environment variables override these settings.",
  ),
  saved: msg("Saved. Restart the server to apply."),
  test: msg("Test"),
  save: msg("Save"),
  saving: msg("Saving…"),
  discard: msg("Discard"),
  disabled: msg("Running: Disabled"),
  invalid: msg("Enter an HTTP or HTTPS endpoint, or leave empty to disable export."),
} as const;

export const telemetryCannotEdit = (environment: string) =>
  msg`This connection lacks permission to change settings on ${{ environment }}.`;
export const telemetryRunning = (url: string) => msg`Running: ${{ url }}`;
export const telemetryRunningFrom = (url: string, variable: string) =>
  msg`Running: ${{ url }} from ${{ variable }}`;
export const telemetryDisabledFrom = (variable: string) =>
  msg`Running: Disabled from ${{ variable }}`;

export const isHttpEndpoint = (url: string) => /^https?:\/\/./i.test(url);

/** An endpoint the environment's process or the desktop set, which the saved one cannot change. */
export function telemetryOverride(
  running: ServerObservability | undefined,
  { key, sourceKey, variableKey }: TelemetrySignal,
) {
  const url = running?.[key];
  const source = running?.[sourceKey];
  if (url === undefined || (source !== "environment" && source !== "bootstrap")) return undefined;
  return {
    url,
    label: source === "environment" ? msg("Set by environment") : msg("Set by desktop"),
    variable: running?.[variableKey],
  };
}

export type EndpointCheck = {
  readonly url: string;
  readonly result: OtlpEndpointCheckResult | null;
};

/** What a test of one endpoint says, and whether it is good, waiting or bad. */
export function telemetryEndpointStatus(url: string, check: EndpointCheck | undefined) {
  if (url === "") return { label: msg({ context: "export disabled" })`Off`, tone: "idle" } as const;
  if (check?.url !== url) return { label: msg("Not checked"), tone: "idle" } as const;
  const { result } = check;
  if (result === null) return { label: msg("Checking…"), tone: "pending" } as const;
  switch (result._tag) {
    case "Accepted":
      return {
        label: msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`,
        tone: "good",
      } as const;
    case "Rejected":
      return { label: msg`Rejected · HTTP ${{ status: result.status }}`, tone: "bad" } as const;
    case "Unreachable":
      return {
        label: result.timedOut ? msg("Timed out") : msg("Unreachable"),
        tone: "bad",
      } as const;
  }
}

/**
 * The save for a telemetry form: only the endpoints the user changed from what was saved when the
 * form opened, and only while the environment still holds that value, so a save never overwrites
 * another client's change. Null when there is nothing to save, an address is not HTTP, or the
 * saved value moved underneath the form.
 */
export function telemetryExportPatch(
  opened: TelemetryUrls,
  current: TelemetryUrls,
  values: TelemetryUrls,
): { readonly observability: Partial<Record<TelemetrySignalKey, string>> } | null {
  const changed = TELEMETRY_SIGNALS.filter(({ key }) => values[key].trim() !== opened[key]);
  if (changed.length === 0) return null;
  for (const { key } of changed) {
    const next = values[key].trim();
    if (current[key] !== opened[key] || (next !== "" && !isHttpEndpoint(next))) return null;
  }
  return {
    observability: Object.fromEntries(changed.map(({ key }) => [key, values[key].trim()])),
  };
}
