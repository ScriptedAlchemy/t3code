import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  ComposerExtensionSurface,
  createComposerController,
  type ComposerActionButtonProps,
} from "@t3tools/plugin-api/ui";
import { hostContextRelease } from "@t3tools/plugin-host-context/release";
import { GTProvider } from "gt-react";
import { useState, type ComponentType } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";

const composerSnapshot = {
  environmentId: "host-context-environment",
  projectId: "host-context-project",
  threadId: "host-context-thread",
  draftKey: "host-context-draft",
  revision: 0,
  text: "",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: false,
  disabledReason: null,
  isRunning: false,
};

function FederatedTargetRoute() {
  return <h1>Federated target route</h1>;
}

it("lets an independently built remote navigate the host router and observe the host locale", async () => {
  createTestFederationHost();
  const release = hostContextRelease();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  expect(installed.registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual([
    `${release.pluginId}/context`,
  ]);

  const owner = createComposerController(composerSnapshot, {
    appendText: () => false,
    replaceText: () => false,
    requestSubmit: () => false,
  });
  using _owner = { [Symbol.dispose]: () => owner.dispose() };
  const ActionButton: ComponentType<ComposerActionButtonProps> = () => null;

  // The host owns the router and the translation provider; the remote only consumes their contexts.
  function HostFrame() {
    const [locale, setLocale] = useState("en");
    return (
      <GTProvider locale={locale} translations={{}}>
        <nav aria-label="Host language">
          <button type="button" onClick={() => setLocale("de")}>
            Switch host language
          </button>
        </nav>
        <ComposerExtensionSurface
          registry={installed.registry}
          controller={owner.controller}
          ActionButton={ActionButton}
        >
          <div data-testid="host-controls">Host controls</div>
        </ComposerExtensionSurface>
        <Outlet />
      </GTProvider>
    );
  }
  const root = createRootRoute({ component: HostFrame });
  const target = createRoute({
    getParentRoute: () => root,
    path: "/federated-target",
    component: FederatedTargetRoute,
  });
  const router = createRouter({
    routeTree: root.addChildren([target]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    disableGlobalCatchBoundary: true,
  });

  await using screen = await render(<RouterProvider router={router} />, { router: false });

  const readout = screen.getByTestId("federated-host-context");
  await expect.element(readout).toHaveTextContent("/ · en");

  const link = screen.getByRole("link", { name: "Open federated target" });
  await expect.element(link).toHaveAttribute("href", "/federated-target");
  await userEvent.click(link);
  await expect
    .element(screen.getByRole("heading", { name: "Federated target route" }))
    .toBeVisible();
  await expect.element(readout).toHaveTextContent("/federated-target · en");

  await userEvent.click(screen.getByRole("button", { name: "Switch host language" }));
  await expect.element(readout).toHaveTextContent("/federated-target · de");
});
