import { derivePhysicalProjectKeyFromPath } from "@t3tools/client-runtime/state/project-grouping";
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  WS_METHODS,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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
import { answerRpc, ENVIRONMENT_ID, installFakeEnvironment, PROJECT_ID } from "./fakeEnvironment";
import { render } from "./render";

const threadType = () => page.getByRole("combobox", { name: "Default thread type" });

async function openThreadSettings(
  search: string,
  options: NonNullable<Parameters<typeof installFakeEnvironment>[1]>,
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
  await expect.element(threadType()).toHaveTextContent("Built-in chat");
  await userEvent.click(threadType());
  await userEvent.click(page.getByRole("option", { name: /^Distribution default/ }));
  await vi.waitFor(() =>
    expect(settings.writes).toEqual([{ defaultThreadPolicySelection: "distribution" }]),
  );
});

it("a project choosing built-in chat leaves the environment's default alone", async () => {
  const project = derivePhysicalProjectKeyFromPath(ENVIRONMENT_ID, "/workspace/render");
  await using settings = await openThreadSettings(`?project=${encodeURIComponent(project)}`, {
    settings: { defaultThreadPolicySelection: "distribution" },
  });
  await expect.element(threadType()).toHaveTextContent("Distribution default");
  await userEvent.click(threadType());
  await userEvent.click(page.getByRole("option", { name: /^Built-in chat/ }));
  await vi.waitFor(() =>
    expect(settings.writes).toEqual([
      {
        projectSettingsOverrides: { [PROJECT_ID]: { defaultThreadPolicySelection: null } },
        projectSettingsOverrideKeys: { [PROJECT_ID]: ["defaultThreadPolicySelection"] },
      },
    ]),
  );
});

it("locks only the thread type for a session that cannot run agents", async () => {
  await using _settings = await openThreadSettings("", {
    permissions: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
  });
  await vi.waitFor(() => expect(threadType().element().closest("[inert]")).not.toBeNull());
  const permissions = page.getByRole("combobox", { name: "Default permissions" });
  await vi.waitFor(() => expect(permissions.element().closest("[inert]")).toBeNull());
});
