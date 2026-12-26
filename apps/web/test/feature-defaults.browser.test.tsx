import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Routes load these lazily; importing them here keeps their load time out of the first test.
import "~/components/ChatView";
import "~/components/settings/SettingsPanels";
import "~/components/settings/SettingsSidebarNav";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  publishServerConfig,
} from "./fakeEnvironment";
import { act, render } from "./render";
import { asLocator, accessibleName } from "./browserActions";
import { within } from "@testing-library/dom";

const threadType = () => page.getByRole("combobox", { name: "Default thread type" });

async function openThreadSettings(
  search: string,
  options: NonNullable<Parameters<typeof installFakeEnvironment>[1]> & {
    readonly distributionThreadPolicyDefault?: undefined;
  },
) {
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([], {
      distributionThreadPolicyDefault: {
        pluginId: "example/review",
        localId: "review",
        contractVersion: "1",
      },
      ...options,
    }),
  );
  // The app keeps the previous test's permissions until it asks again.
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  const writes: ServerSettingsPatch[] = [];
  stack.use(
    answerRpc(WS_METHODS.serverUpdateSettings, ({ patch }: { patch: ServerSettingsPatch }) => {
      writes.push(patch);
      return Effect.succeed(DEFAULT_SERVER_SETTINGS);
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/settings/threads${search}`] }));
  await router.load();
  // AppRoot owns the application router.
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(threadType()).toBeVisible();
  const owned = stack.move();
  return { writes, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

it("opts an environment into the distribution's default thread type", async () => {
  await using settings = await openThreadSettings("", {});
  await expect.element(threadType()).toContainText("Built-in chat");
  await asLocator(threadType()).click();
  await page.getByRole("option", { name: /^Distribution default/ }).click();
  await rs.waitFor(() =>
    expect(settings.writes).toEqual([{ defaultThreadPolicySelection: "distribution" }]),
  );
});

it("a project choosing built-in chat leaves the environment's default alone", async () => {
  const project = derivePhysicalProjectKeyFromPath(ENVIRONMENT_ID, "/workspace/render");
  await using settings = await openThreadSettings(`?project=${encodeURIComponent(project)}`, {
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  await expect.element(threadType()).toContainText("Distribution default");
  await asLocator(threadType()).click();
  await page.getByRole("option", { name: /^Built-in chat/ }).click();
  await rs.waitFor(() =>
    expect(settings.writes).toEqual([
      {
        projectSettingsOverrides: { [PROJECT_ID]: { defaultThreadPolicySelection: null } },
        projectSettingsOverrideKeys: { [PROJECT_ID]: ["defaultThreadPolicySelection"] },
      },
    ]),
  );
});

it("resets an environment to built-in chat", async () => {
  await using settings = await openThreadSettings("", {
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  await page.getByRole("button", { name: "Reset default thread type to default" }).click();
  await rs.waitFor(() => expect(settings.writes).toEqual([{ defaultThreadPolicySelection: null }]));
});

it("a project can see and remove built-in chat after the default is gone", async () => {
  const project = derivePhysicalProjectKeyFromPath(ENVIRONMENT_ID, "/workspace/render");
  await using settings = await openThreadSettings(`?project=${encodeURIComponent(project)}`, {
    distributionThreadPolicyDefault: undefined,
    distributionThreadPolicyDefaultAvailable: false,
    settings: {
      projectSettingsOverrides: { [PROJECT_ID]: { defaultThreadPolicySelection: null } },
    },
  });
  await expect.element(threadType()).toContainText("Built-in chat");
  await page.getByRole("button", { name: "Reset Default thread type to default" }).click();
  await rs.waitFor(() =>
    expect(settings.writes).toMatchObject([
      { projectSettingsOverrideKeys: { [PROJECT_ID]: ["defaultThreadPolicySelection"] } },
    ]),
  );
  expect(settings.writes[0]?.projectSettingsOverrides?.[PROJECT_ID] ?? {}).not.toHaveProperty(
    "defaultThreadPolicySelection",
  );
});

const fits = (element: Element) =>
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
const selectedValue = () =>
  within(document.body)
    .getByRole("combobox", { name: accessibleName("Default thread type", false) })
    .querySelector('[data-slot="select-value"]')!;

it("shows a whole plugin kind name on a narrow screen", async () => {
  await page.viewport(390, 844);
  const kind = {
    pluginId: "example.organization/thorough-review-companion",
    localId: "careful-security-review",
    contractVersion: "1",
  };
  await using _settings = await openThreadSettings("", {
    settings: { defaultThreadPolicySelection: { kind, configVersion: 1, config: {} } },
  });
  await expect.element(threadType()).toContainText(`${kind.pluginId}/${kind.localId}`);
  fits(selectedValue());
});

it("shows the whole reason on a narrow screen", async () => {
  await page.viewport(390, 844);
  await using _settings = await openThreadSettings("", {
    distributionThreadPolicyDefaultAvailable: false,
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  const reason = page.getByText(/^The distribution default cannot run on .+ are refused there\.$/);
  await expect.element(reason).toBeVisible();
  fits(
    within(document.body).getByText(
      /^The distribution default cannot run on .+ are refused there\.$/,
    ),
  );
  fits(selectedValue());

  // The plugin recovers while this page is open.
  await act(() => publishServerConfig({ distributionThreadPolicyDefaultAvailable: true }));
  await expect.element(reason).not.toBeAttached();
  await expect.element(threadType()).toContainText("Distribution default");
});

it("locks only the thread type for a session that cannot run agents", async () => {
  await using _settings = await openThreadSettings("", {
    permissions: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
  });
  await rs.waitFor(() =>
    expect(
      within(document.body)
        .getByRole("combobox", { name: accessibleName("Default thread type", false) })
        .closest("[inert]"),
    ).not.toBeNull(),
  );
  await rs.waitFor(() =>
    expect(
      within(document.body)
        .getByRole("combobox", { name: accessibleName("Default permissions", false) })
        .closest("[inert]"),
    ).toBeNull(),
  );
});
