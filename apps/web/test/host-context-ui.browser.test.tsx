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
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";
import { HostViewSurface } from "~/components/plugins/HostViewSurface";
import ReadOnlySourcePreview from "~/components/files/ReadOnlySourcePreview";
import { SettingsSection } from "~/components/settings/settingsLayout";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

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

function PublicViewHost({ text }: { readonly text: string }) {
  const scope = {
    environmentId: "view-environment",
    projectId: "view-project",
    threadId: "view-thread",
  };
  return (
    <>
      <HostViewSurface
        surface="timeline.message"
        scope={scope}
        data={{ messageId: "message", role: "assistant", text: "Response", streaming: false }}
      >
        <p>Host response</p>
      </HostViewSurface>
      <HostViewSurface
        surface="timeline.actions"
        scope={scope}
        data={{ messageId: "message", role: "assistant", text: "Response", streaming: false }}
      >
        <button type="button">Host message action</button>
      </HostViewSurface>
      <HostViewSurface
        surface="sidebar.thread"
        scope={scope}
        data={{ title: "Thread", active: true }}
      >
        <p>Host thread row</p>
      </HostViewSurface>
      <HostViewSurface
        surface="thread.details"
        scope={scope}
        data={{ projectName: "Project", workingDirectory: "/project" }}
      >
        <p>Host details</p>
      </HostViewSurface>
      <HostViewSurface
        surface="thread.linked-items"
        scope={scope}
        data={{ items: [{ id: "pr-1", title: "A pull request", kind: "pull-request" }] }}
      >
        <p>Host linked items</p>
      </HostViewSurface>
      <SettingsSection id="extension-view-settings" title="Host settings">
        <p>Host setting controls</p>
      </SettingsSection>
      <div className="flex h-50">
        <ReadOnlySourcePreview name="view.txt" text={text} viewScope={scope} />
      </div>
    </>
  );
}

it("composes independently emitted views and restores the host file renderer after failure and unload", async () => {
  const release = hostContextRelease();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    plugins: [{ enabled: true, release }],
    selectedViews: { "file.preview": `${release.pluginId}/file` },
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  await using screen = await render(<PublicViewHost text="Original source" />);
  for (const surface of [
    "timeline.message",
    "timeline.actions",
    "sidebar.thread",
    "thread.details",
    "thread.linked-items",
  ]) {
    await expect
      .element(screen.getByTestId(`federated-view-${surface}`))
      .toHaveTextContent(`${surface} · view-environment · view-thread`);
  }
  await expect
    .element(screen.getByTestId("federated-view-settings.section"))
    .toHaveTextContent("settings.section · device · none");
  await expect
    .element(screen.getByTestId("federated-view-file.preview"))
    .toHaveTextContent("view.txt · view-environment · view-thread");
  await expect.element(screen.getByText("Host setting controls")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Host message action" })).toBeVisible();
  await page.screenshot({ path: "./__screenshots__/host-views-selected.png" });

  await screen.rerender(<PublicViewHost text="[fixture-view-crash] retained source" />);
  await expect.element(screen.getByTestId("federated-view-file.preview")).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("[fixture-view-crash] retained source", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByTestId("federated-view-timeline.message")).toBeVisible();
  expect(installed.registry.getSnapshot().diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ contributionId: `${release.pluginId}/file`, stage: "render" }),
    ]),
  );

  installed.registry.markUnavailable(release.pluginId, new Error("Withdrawn"));
  await expect
    .element(screen.getByTestId("federated-view-timeline.message"))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Host response")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Host message action" })).toBeVisible();
  await page.screenshot({ path: "./__screenshots__/host-views-fallback.png" });
});

it("clears a captured source selection when its host renderer leaves the view", async () => {
  const selected = Promise.withResolvers<string>();
  const reportSelection = vi.fn((value: string | null) => {
    if (value !== null) selected.resolve(value);
  });
  const source = "Selection owned by the host.";
  await getSyntaxHighlighterPromise("text");
  await using screen = await render(
    <div className="flex h-50 flex-col">
      <ReadOnlySourcePreview
        name="selected.txt"
        text={source}
        onSelectionChange={reportSelection}
      />
    </div>,
  );
  await expect.element(screen.getByText(source)).toBeVisible();
  const row = screen.container
    .querySelector("diffs-container")!
    .shadowRoot!.querySelector("[data-line]")!;
  await userEvent.click(row);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  expect(await selected.promise).toBe(source);
  await screen.rerender(<p>Replacement renderer</p>);
  expect(reportSelection).toHaveBeenLastCalledWith(null);
});
