import "~/index.css";

import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import * as Effect from "effect/Effect";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  makeServerConfig,
  publishServerConfig,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

rs.mock("../../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    rs.requireActual<
      typeof import("../../../../../packages/client-runtime/src/connection/driver.ts")
    >("../../../../../packages/client-runtime/src/connection/driver.ts"),
    rs.requireActual<typeof import("../../../test/fakeEnvironment")>(
      "../../../test/fakeEnvironment",
    ),
    rs.requireActual<typeof import("effect/Layer")>("effect/Layer"),
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const publish = (enabled: boolean, running: boolean) => {
  const { environment, settings } = makeServerConfig([], false, { externalHistory: { enabled } });
  publishServerConfig({
    settings,
    featurePlugins: running
      ? [
          {
            pluginId: "t3/external-history",
            releaseId: "v1",
            hostApiVersion: "1",
            available: true,
            operations: [],
          },
        ]
      : [],
    environment: {
      ...environment,
      capabilities: { ...environment.capabilities, ...(running && { externalHistory: 1 }) },
    },
  });
};
const allow = page.getByRole("switch", { name: /^Allow external history search/ });
const openPlugin = page.getByRole("link", { name: /^Open the plugin on/ });

it("keeps a saved history permission revocable when the plugin disappears", async () => {
  using _environment = installFakeEnvironment([], {
    permissions: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
  });
  const patches: ServerSettingsPatch[] = [];
  using _update = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { readonly patch: ServerSettingsPatch }) => {
      patches.push(patch);
      if (patches.length === 1)
        return Effect.fail(
          new ServerSettingsError({ settingsPath: "fixture", operation: "write-file" }),
        );
      publish(false, false);
      return Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, externalHistory: { enabled: false } });
    },
  );
  publish(true, true);
  await using _app = await openApp("/settings/plugins");

  await expect.element(openPlugin).toBeVisible();
  await expect.element(allow).toBeChecked();
  await allow.click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(allow).toBeChecked();
  publish(true, false);
  await expect.element(openPlugin).not.toBeAttached();
  await expect.element(allow).toBeChecked();
  await allow.click();
  await expect.element(allow).not.toBeAttached();
  await expect.element(page.getByRole("alert")).not.toBeAttached();
  expect(patches).toEqual([
    { externalHistory: { enabled: false } },
    { externalHistory: { enabled: false } },
  ]);
});

it("keeps the history permission read-only without settings access", async () => {
  using _environment = installFakeEnvironment([], { permissions: [AuthOrchestrationReadScope] });
  publish(true, true);
  await using app = await openApp("/settings/plugins");
  // The grant of an earlier test outlives its app.
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));

  await expect.element(allow).toBeDisabled();
  await expect
    .element(page.getByText("This connection cannot change environment settings."))
    .toBeVisible();
  await openPlugin.click();
  await expect
    .poll(() => app.router.state.location.pathname)
    .toBe("/settings/plugins/t3/external-history");
});
