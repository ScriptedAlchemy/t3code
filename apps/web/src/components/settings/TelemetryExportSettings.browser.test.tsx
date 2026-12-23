import { render } from "../../../test/render";
import { DEFAULT_SERVER_SETTINGS, type ServerObservability } from "@t3tools/contracts";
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
  ...actualEffectAtomReact,
  useAtomValue: (() => true) as never,
}));
rs.mock(import("../../state/use-atom-command"), () => ({
  ...actualStateUseAtomCommand,
  useAtomCommand: ((command: unknown) =>
    command === "updateSettings"
      ? updateSettings
      : command === checkOtlpEndpointCommand
        ? checkOtlpEndpoint
        : rs.fn()) as never,
}));
rs.mock(import("../../state/server"), () => {
  const actual = actualStateServer;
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
  ...actualSettingsScopeContext,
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
  ...actualUseScopedSettings,
  useScopedSettings: ((select: (settings: typeof state) => unknown) => select(state)) as never,
}));

import { StatBlock } from "./DiagnosticsSettings";
import * as actualEffectAtomReact from "@effect/atom-react" with { rstest: "importActual" };
import * as actualStateUseAtomCommand from "../../state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualStateServer from "../../state/server" with { rstest: "importActual" };
import * as actualSettingsScopeContext from "./SettingsScopeContext" with {
  rstest: "importActual",
};
import * as actualUseScopedSettings from "./useScopedSettings" with { rstest: "importActual" };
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
