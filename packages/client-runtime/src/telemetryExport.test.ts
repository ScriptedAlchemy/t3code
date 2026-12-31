import { describe, expect, it } from "@rstest/core";

import {
  telemetryEndpointStatus,
  telemetryExportPatch,
  telemetryOverride,
} from "./telemetryExport.ts";

const none = { otlpTracesUrl: "", otlpMetricsUrl: "", otlpLogsUrl: "" };

describe("telemetry export", () => {
  it("saves only the endpoints the user changed, while the environment still holds them", () => {
    const values = { ...none, otlpTracesUrl: " https://collector/v1/traces " };
    expect(telemetryExportPatch(none, none, values)).toEqual({
      observability: { otlpTracesUrl: "https://collector/v1/traces" },
    });
    // Nothing changed, or only what another client changed: nothing to save.
    expect(telemetryExportPatch(none, none, none)).toBeNull();
    expect(
      telemetryExportPatch(none, { ...none, otlpLogsUrl: "https://other/v1/logs" }, values),
    ).toEqual({ observability: { otlpTracesUrl: "https://collector/v1/traces" } });
    // Another client saved this same endpoint meanwhile: the form does not overwrite it.
    expect(
      telemetryExportPatch(none, { ...none, otlpTracesUrl: "https://other/v1/traces" }, values),
    ).toBeNull();
    // Only HTTP addresses, or empty to turn export off.
    expect(
      telemetryExportPatch(none, none, { ...none, otlpTracesUrl: "file:///tmp/x" }),
    ).toBeNull();
    const on = { ...none, otlpLogsUrl: "https://collector/v1/logs" };
    expect(telemetryExportPatch(on, on, none)).toEqual({ observability: { otlpLogsUrl: "" } });
  });

  it("names who set an endpoint the saved one cannot change, and how a test went", () => {
    const traces = {
      key: "otlpTracesUrl",
      sourceKey: "otlpTracesSource",
      variableKey: "otlpTracesVariable",
    } as const;
    const running = {
      otlpTracesUrl: "https://env/v1/traces",
      otlpTracesSource: "environment",
      otlpTracesVariable: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    } as never;
    expect(telemetryOverride(running, traces as never)).toMatchObject({
      url: "https://env/v1/traces",
      variable: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    });
    expect(telemetryOverride(undefined, traces as never)).toBeUndefined();
    expect(telemetryEndpointStatus("", undefined).tone).toBe("idle");
    expect(telemetryEndpointStatus("https://a", { url: "https://a", result: null }).tone).toBe(
      "pending",
    );
    expect(
      telemetryEndpointStatus("https://a", {
        url: "https://a",
        result: { _tag: "Rejected", status: 401 } as never,
      }).tone,
    ).toBe("bad");
    // A test of an address the user has since edited no longer applies.
    expect(
      telemetryEndpointStatus("https://b", {
        url: "https://a",
        result: { _tag: "Accepted", latencyMs: 3 } as never,
      }).tone,
    ).toBe("idle");
  });
});
