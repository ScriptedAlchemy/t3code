import { render } from "../../../test/render";
import type { ServerObservability } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { setLocale } from "gt-react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const { state, updateSettings, checkOtlpEndpoint, checkOtlpEndpointCommand } = rs.hoisted(() => ({
  state: {
    observability: {} as typeof DEFAULT_SERVER_SETTINGS.observability,
    serverConfig: { environment: { capabilities: {} } } as {
      environment: { capabilities: { otlpEndpointCheck?: boolean } };
      observability?: ServerObservability;
    },
  },
  updateSettings: rs.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  checkOtlpEndpoint: rs.fn(async (_request: unknown) => ({
    _tag: "Success" as const,
    value: { _tag: "Accepted" as const, latencyMs: 12 },
  })),
  checkOtlpEndpointCommand: { permissionAtom: () => null },
}));

rs.mock(import("@effect/atom-react"), () => ({
  ...rs.requireActual<typeof import("@effect/atom-react")>("@effect/atom-react"),
  useAtomValue: (() => true) as never,
}));
rs.mock(import("../../state/use-atom-command"), () => ({
  ...rs.requireActual<typeof import("../../state/use-atom-command")>(
    "../../state/use-atom-command",
  ),
  useAtomCommand: ((command: unknown) =>
    command === "updateSettings"
      ? updateSettings
      : command === checkOtlpEndpointCommand
        ? checkOtlpEndpoint
        : rs.fn()) as never,
}));
rs.mock(import("../../state/server"), () => {
  const actual = rs.requireActual<typeof import("../../state/server")>("../../state/server");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings",
      checkOtlpEndpoint: checkOtlpEndpointCommand,
    } as unknown as typeof actual.serverEnvironment,
  };
});
rs.mock(import("./SettingsScopeContext"), () => ({
  ...rs.requireActual<typeof import("./SettingsScopeContext")>("./SettingsScopeContext"),
  useSettingsScope: (() => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: "env",
      label: "MAC1",
      serverConfig: state.serverConfig,
    },
  })) as never,
}));
rs.mock(import("./useScopedSettings"), () => ({
  ...rs.requireActual<typeof import("./useScopedSettings")>("./useScopedSettings"),
  useScopedSettings: ((select: (settings: typeof state) => unknown) => select(state)) as never,
}));

import { StatBlock } from "./DiagnosticsSettings";

import { within } from "@testing-library/dom";

it("names diagnostics stat details buttons in the selected language", async () => {
  await using _screen = await render(
    <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />,
    { locale: "de" },
  );

  const details = page.getByRole("button", { name: /Arbeitsspeicher/ });
  await expect.element(details).toHaveAccessibleName("Details zu Arbeitsspeicher");
  const button = within(document.body).getByRole("button", { name: /Arbeitsspeicher/ });
  await setLocale("en");
  await expect.element(details).toHaveAccessibleName("Arbeitsspeicher details");
  expect(within(document.body).getByRole("button", { name: /Arbeitsspeicher/ })).toBe(button);
});
