import { afterEach, describe, expect, it, rs } from "@rstest/core";

import { formatDiagnosticsDuration } from "./DiagnosticsSettings.logic";
import * as actualI18nRuntime from "../../i18n/runtime" with { rstest: "importActual" };

const runtime = rs.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
rs.mock("../../i18n/runtime", () => ({
  ...actualI18nRuntime,
  getFormattingLocale: () => runtime.formattingLocale,
}));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatDiagnosticsDuration", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatDiagnosticsDuration(1_500)).toBe("1,50 s");
    expect(formatDiagnosticsDuration(12_340)).toBe("12,3 s");
  });

  it("writes whole milliseconds in the locale's digits", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatDiagnosticsDuration(999.4)).toBe("٩٩٩ ms");
  });

  it("keeps rounding and drops an all-zero fraction", () => {
    expect(formatDiagnosticsDuration(999.4)).toBe("999 ms");
    expect(formatDiagnosticsDuration(1_999.6)).toBe("2 s");
    expect(formatDiagnosticsDuration(10_000)).toBe("10 s");
  });
});
