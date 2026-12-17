import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  DEFAULT_SERVER_SETTINGS,
  WS_METHODS,
  type ServerSettingsPatch,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { ENVIRONMENT_ID, PROJECT_ID, answerRpc, installFakeEnvironment } from "./fakeEnvironment";
import { render } from "./render";

const declared: ThreadPolicySelection = {
  kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { mode: "thorough" },
};

it("limits thread type choices to the server declaration and resets a stored custom pick", async () => {
  using _environment = installFakeEnvironment([], {
    settings: { defaultThreadPolicySelection: declared },
  });
  const writes: ServerSettingsPatch[] = [];
  using _updates = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) => {
      writes.push(patch);
      return Effect.succeed(DEFAULT_SERVER_SETTINGS);
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/settings/threads?machine=${ENVIRONMENT_ID}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const trigger = page.getByRole("combobox", { name: "Default thread type" });
  await expect.element(trigger).toHaveTextContent("example/review/review");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: "Built-in chat" })).toBeVisible();
  expect(page.getByRole("option", { name: "Distribution default" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(page.getByRole("button", { name: "Reset default thread type to default" }));
  await vi.waitFor(() => expect(writes).toEqual([{ defaultThreadPolicySelection: null }]));
  using _updated = installFakeEnvironment([], {
    distributionThreadPolicyDefault: declared,
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  await expect.element(trigger).toHaveTextContent("Distribution default");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Built-in chat" }));
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual({ defaultThreadPolicySelection: null });
});

it("writes a project override without changing the machine default", async () => {
  using _environment = installFakeEnvironment([], {
    distributionThreadPolicyDefault: declared,
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  const writes: ServerSettingsPatch[] = [];
  using _updates = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { patch: ServerSettingsPatch }) => {
      writes.push(patch);
      return Effect.succeed(DEFAULT_SERVER_SETTINGS);
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const project = derivePhysicalProjectKeyFromPath(ENVIRONMENT_ID, "/workspace/render");
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/settings/threads?project=${encodeURIComponent(project)}`],
    }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const trigger = page.getByRole("combobox", { name: "Default thread type" });
  await expect.element(trigger).toHaveTextContent("Distribution default");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Built-in chat" }));
  await vi.waitFor(() =>
    expect(writes).toEqual([
      {
        projectSettingsOverrides: { [PROJECT_ID]: { defaultThreadPolicySelection: null } },
      },
    ]),
  );
});
