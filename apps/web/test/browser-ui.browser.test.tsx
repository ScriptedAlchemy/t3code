import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { browserActionRelease } from "@t3tools/plugin-browser-action/release";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { webThreadLabelService } from "@t3tools/plugin-thread-context/web-service-metadata";
import {
  BrowserParts,
  useBrowserController,
  createBrowserController,
  BrowserExtensionSurface as PublicBrowserExtensionSurface,
  type BrowserActionButtonProps,
  type BrowserController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { Button } from "~/components/ui/button";
import { GTProvider } from "gt-react";

import de from "../src/i18n/translations/de.json";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { BrowserExtensionSurface } from "~/components/preview/BrowserExtensionSurface";
import { HostWorkspacePanel } from "~/components/plugins/HostWorkspacePanel";
import { PreviewChromeRow } from "~/components/preview/PreviewChromeRow";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import {
  applyPreviewDesktopState,
  reconcilePreviewServerSessions,
  useThreadPreviewState,
  type DesktopPreviewOverlay,
} from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { act, render } from "./render";
import { createTestFederationHost } from "./federationHost";

const mocks = vi.hoisted(() => ({
  connection: {},
  canOperate: true,
  navigate: vi.fn(async (_tabId: string, _url: string) => {}),
  reload: vi.fn(async (_tabId: string) => {}),
  streamNavigate: vi.fn((_url: string) => true),
  streamReload: vi.fn(() => true),
  streamTakeControl: vi.fn(() => true),
}));

it("supplies the public feature client to real browser and workspace contributions", async () => {
  const release: UiPluginRelease = {
    ...browserActionRelease(),
    contributions: [
      { localId: "browser", kind: "browser.toolbar", order: 0 },
      { localId: "menu", kind: "browser.menu", order: 0 },
      { localId: "panel", kind: "browser.panel", order: 0 },
      { localId: "workspace", kind: "workspace.panel", title: "Test workspace", order: 0 },
    ],
  };
  const clients = new Map<string, FeatureClient>();
  function ClientProbe({ surface }: { surface: string }) {
    const client = useFeatureClient();
    return (
      <button type="button" data-testid={surface} onClick={() => clients.set(surface, client)}>
        {typeof client.invoke}
      </button>
    );
  }
  const call = (client: FeatureClient) =>
    client.service(release.pluginId, "inert", webThreadLabelService, "fixture");
  let fromCleanup: ReturnType<typeof call> | undefined;
  const installed = await initializeFederatedUiPlugins(
    { format: 1, plugins: [{ enabled: true, release }] },
    async () => ({
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        activate: (onCleanup) => {
          onCleanup(() => {
            fromCleanup = call(clients.get("browser-feature-client")!);
          });
        },
        contributions: [
          {
            localId: "browser",
            kind: "browser.toolbar",
            Component: () => <ClientProbe surface="browser-feature-client" />,
          },
          {
            localId: "menu",
            kind: "browser.menu",
            Component: () => <ClientProbe surface="menu-feature-client" />,
          },
          {
            localId: "panel",
            kind: "browser.panel",
            Component: () => <ClientProbe surface="panel-feature-client" />,
          },
          {
            localId: "workspace",
            kind: "workspace.panel",
            Component: () => <ClientProbe surface="workspace-feature-client" />,
          },
        ],
      } satisfies UiPlugin,
    }),
  );
  using _plugins = { [Symbol.dispose]: installed.dispose };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <DirectSurface />
      <HostWorkspacePanel
        contributionId={`${release.pluginId}/workspace`}
        threadRef={threadRef}
        projectId={ProjectId.make("owned-project")}
        composerDraftTarget={threadRef}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("browser-feature-client")).toHaveTextContent("function");
  await expect
    .element(screen.getByTestId("workspace-feature-client"))
    .toHaveTextContent("function");
  await userEvent.click(screen.getByRole("button", { name: "Browser extensions" }));
  await expect.element(page.getByTestId("menu-feature-client")).toHaveTextContent("function");
  await userEvent.click(page.getByRole("menuitem", { name: "Show extension panels" }));
  await expect.element(screen.getByTestId("panel-feature-client")).toHaveTextContent("function");
  await screen.getByTestId("browser-feature-client").click();
  await screen.getByTestId("panel-feature-client").click();
  const toolbar = clients.get("browser-feature-client")!;
  const panel = clients.get("panel-feature-client")!;
  // There is no connected backend in this fixture. A live client reports unavailable.
  await expect(call(toolbar)).resolves.toMatchObject({ code: "unavailable" });
  await expect(call(panel)).resolves.toMatchObject({ code: "unavailable" });

  await userEvent.click(screen.getByRole("button", { name: "Browser extensions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Hide extension panels" }));
  await expect.element(screen.getByTestId("panel-feature-client")).not.toBeInTheDocument();
  await expect(call(panel)).resolves.toMatchObject({ code: "cancelled" });
  await expect(call(toolbar)).resolves.toMatchObject({ code: "unavailable" });
  await act(() => installed.dispose());
  await expect(fromCleanup).resolves.toMatchObject({ code: "cancelled" });
});

function DirectSurface() {
  const [panelContainer, setPanelContainer] = useState<HTMLDivElement | null>(null);
  const ref = useRef<ServerBrowserHandle>(null);
  return (
    <>
      <div ref={setPanelContainer} />
      <BrowserExtensionSurface
        panelContainer={panelContainer}
        threadRef={threadRef}
        session={initialSession}
        serverEpoch="scoped-fixture"
        desktopOverlay={desktop}
        renderer="native"
        streamControl="none"
        followActiveTab={false}
        visible
        serverSurfaceRef={ref}
      />
    </>
  );
}

vi.mock(import("~/state/session"), async (original) => {
  const base = await original();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const transport = Atom.make(AsyncResult.success(Option.some(mocks.connection)));
  return {
    ...base,
    environmentSession: {
      ...base.environmentSession,
      transportSessionAtom: (() => transport) as never,
    },
    useEnvironmentScope: () => mocks.canOperate,
    readEnvironmentScope: () => mocks.canOperate,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  readPrimaryEnvironmentId: () => null,
}));
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: { navigate: mocks.navigate, refresh: mocks.reload } as never,
}));
vi.mock(import("~/browserHistoryStore"), async (original) => ({
  ...(await original()),
  recordVisitForThread: () => {},
}));

interface FixtureModule {
  readonly uiPlugin: UiPlugin;
  readonly runtimeIdentity: {
    readonly useState: typeof useState;
    readonly useBrowserController: typeof useBrowserController;
    readonly BrowserParts: typeof BrowserParts;
    readonly getRetainedController: () => BrowserController | null;
  };
}

function FixtureActionButton(props: BrowserActionButtonProps) {
  return <Button type="button" {...props} />;
}

function ControllerSwapAction() {
  const { snapshot, actions } = useBrowserController();
  return (
    <BrowserParts.ActionButton
      disabled={!snapshot.canReload}
      onClick={() => {
        void actions.reload();
      }}
    >
      {snapshot.title}
    </BrowserParts.ActionButton>
  );
}

let remote: FixtureModule | null = null;
async function loadFixture(release: UiPluginRelease) {
  const name = `browser_fixture_${release.pluginId.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const runtime = createTestFederationHost();
  runtime.registerRemotes([
    { name, entry: new URL(release.artifacts.web.entry, window.location.href).href },
  ]);
  const loaded = await runtime.loadRemote<FixtureModule>(name + "/ui");
  expect(loaded?.runtimeIdentity.useState).toBe(useState);
  expect(loaded?.runtimeIdentity.useBrowserController).toBe(useBrowserController);
  expect(loaded?.runtimeIdentity.BrowserParts).toBe(BrowserParts);
  remote = loaded ?? null;
  return loaded;
}

const threadRef = {
  environmentId: EnvironmentId.make("browser-fixture-environment"),
  threadId: ThreadId.make("browser-fixture-thread"),
};
const initialSession: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "browser-fixture-tab",
  runtime: "desktop",
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  canGoBack: true,
  canGoForward: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const desktop: DesktopPreviewOverlay = {
  viewerSize: null,
  hasWebContents: true,
  navStatus: initialSession.navStatus,
  canGoBack: true,
  canGoForward: false,
  loading: false,
  zoomFactor: 1,
  pictureInPicture: false,
  colorScheme: "system",
  audioMuted: false,
  audible: false,
  controller: "human",
  favicon: null,
};

function PreviewFixture(props: {
  readonly visible: boolean;
  readonly streamControl: "human" | "other";
}) {
  const state = useThreadPreviewState(threadRef);
  const session = state.activeTabId ? state.sessions[state.activeTabId] : undefined;
  const input = useRef<HTMLInputElement | null>(null);
  const [panelContainer, setPanelContainer] = useState<HTMLDivElement | null>(null);
  const stream = useRef<ServerBrowserHandle | null>({
    navigate: mocks.streamNavigate,
    reload: mocks.streamReload,
    takeControl: mocks.streamTakeControl,
    history: () => {},
    stopLoading: () => {},
    viewport: () => {},
    canvas: () => null,
  });
  const renderer = session?.runtime === "server" ? "streamed" : "native";
  return (
    <div className="mx-auto max-w-4xl rounded-lg border bg-background">
      <PreviewChromeRow
        url={session?.navStatus._tag === "Idle" ? "" : (session?.navStatus.url ?? "")}
        loading={false}
        canGoBack={true}
        canGoForward={false}
        refreshDisabled={false}
        urlInputRef={input}
        onBack={() => {}}
        onForward={() => {}}
        onRefresh={() => {}}
        onStopLoading={() => {}}
        onSubmit={() => {}}
        onPictureInPicture={() => {}}
        onCapture={() => {}}
        onPickElement={() => {}}
        extensionActions={
          session ? (
            <BrowserExtensionSurface
              panelContainer={panelContainer}
              threadRef={threadRef}
              session={session}
              serverEpoch={state.serverEpoch}
              desktopOverlay={
                renderer === "native" ? (state.desktopByTabId[session.tabId] ?? null) : null
              }
              renderer={renderer}
              streamControl={props.streamControl}
              followActiveTab
              visible={props.visible}
              serverSurfaceRef={stream}
            />
          ) : null
        }
      />
      <div ref={setPanelContainer} />
      <div className="grid min-h-48 place-items-center p-8">Browser contribution fixture</div>
    </div>
  );
}

function view(visible = true, streamControl: "human" | "other" = "human", locale = "en") {
  return (
    <GTProvider
      locale={locale}
      translations={
        locale === "de" ? ({ de } as unknown as Record<string, Record<string, never>>) : {}
      }
    >
      <AppAtomRegistryProvider>
        <PreviewFixture visible={visible} streamControl={streamControl} />
      </AppAtomRegistryProvider>
    </GTProvider>
  );
}

it("loads an independent browser action into the real preview chrome and revokes stale host handles", async () => {
  mocks.navigate.mockClear();
  mocks.reload.mockClear();
  mocks.streamNavigate.mockClear();
  mocks.streamReload.mockClear();
  mocks.canOperate = true;
  const installed = await initializeFederatedUiPlugins(
    {
      format: 1,
      plugins: [{ enabled: true, release: browserActionRelease() }],
    },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  reconcilePreviewServerSessions(threadRef, {
    serverEpoch: "epoch-a",
    revision: 1,
    sessions: [initialSession],
  });
  applyPreviewDesktopState(threadRef, initialSession.tabId, desktop);
  const oldViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 700);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(oldViewport.width, oldViewport.height),
  };
  await using screen = await render(view());
  const open = screen.getByRole("button", { name: "Open test page", exact: true });
  await expect.element(open).toBeEnabled();
  await userEvent.click(open);
  // The host owns a visible result for every toolbar action, translated by the app.
  const hostStatus = screen.getByRole("status", { name: "" }).filter({ hasText: "Done" });
  await expect.element(hostStatus).toBeVisible();
  await expect.element(hostStatus).not.toHaveClass("sr-only");
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
    previewRuntimeTabId(threadRef, "epoch-a", initialSession.tabId),
    "https://example.com/federated-browser",
  );
  await userEvent.click(screen.getByRole("button", { name: "Browser extensions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Show extension panels" }));
  await expect.element(screen.getByTestId("browser-panel-title")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Browser extensions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Reload", exact: true }));
  expect(mocks.reload).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: "Refresh", exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Float preview over chat" }))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Capture screenshot" })).toBeVisible();
  await page.screenshot({ path: "__screenshots__/browser-plugin-native.png" });
  const retained = remote?.runtimeIdentity.getRetainedController();
  if (!retained) throw new Error("expected the emitted fixture's host controller");

  expect(await retained.actions.navigate("https://blocked.example/private")).toEqual({
    status: "refused",
    reason: "navigation-policy",
  });
  expect(mocks.navigate).toHaveBeenCalledTimes(1);
  mocks.canOperate = false;
  expect(await retained.actions.reload()).toEqual({
    status: "refused",
    reason: "permission-denied",
  });
  mocks.canOperate = true;
  let stale: Awaited<ReturnType<BrowserController["actions"]["reload"]>> | undefined;
  await act(async () => {
    reconcilePreviewServerSessions(threadRef, {
      serverEpoch: "epoch-b",
      revision: 1,
      sessions: [{ ...initialSession, runtime: "server", headless: true }],
    });
    stale = await retained.actions.reload();
  });
  expect(stale).toEqual(expect.objectContaining({ status: "refused" }));
  await expect.element(screen.getByRole("button", { name: "Reload", exact: true })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Reload", exact: true }));
  expect(mocks.streamReload).toHaveBeenCalledTimes(1);
  expect(mocks.reload).toHaveBeenCalledTimes(1);

  const streamed = remote?.runtimeIdentity.getRetainedController();
  if (!streamed) throw new Error("expected the new stream controller");
  mocks.streamReload.mockReturnValue(false);
  expect(await streamed.actions.reload()).toEqual({ status: "refused", reason: "not-controlling" });
  // Another viewer holds control: the first click takes control and runs the action,
  // so the button stays enabled instead of demanding a second click.
  mocks.streamReload.mockReturnValue(true);
  mocks.streamTakeControl.mockClear();
  await screen.rerender(view(true, "other"));
  const reload = screen.getByRole("button", { name: "Reload", exact: true });
  await expect.element(reload).toBeEnabled();
  await userEvent.click(reload);
  expect(mocks.streamTakeControl).toHaveBeenCalledTimes(1);
  expect(mocks.streamReload).toHaveBeenCalledTimes(3);
  await page.screenshot({ path: "__screenshots__/browser-plugin-observer.png" });
  await screen.rerender(view(true, "human", "de"));
  await expect.element(screen.getByRole("button", { name: "Testseite öffnen" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Neu laden" }));
  await expect.element(screen.getByRole("status").filter({ hasText: "Fertig" })).toBeVisible();
  expect(mocks.streamReload).toHaveBeenCalledTimes(4);
  await screen.rerender(view(false, "human"));
  expect(await streamed.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
  await screen.unmount();
  expect(await streamed.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
  expect(mocks.reload).toHaveBeenCalledTimes(1);
});

it("follows a replacement controller on the same public browser surface", async () => {
  const release: UiPluginRelease = {
    ...browserActionRelease(),
    contributions: [{ localId: "navigate", kind: "browser.toolbar", order: 10 }],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [
        { localId: "navigate", kind: "browser.toolbar", Component: ControllerSwapAction },
      ],
    },
  });
  const firstReload = vi.fn(async () => ({ status: "dispatched" }) as const);
  const secondReload = vi.fn(async () => ({ status: "dispatched" }) as const);
  const first = createBrowserController(
    {
      target: {
        environmentId: "swap-environment",
        threadId: "swap-thread",
        tabId: "swap-tab",
        generation: "swap-surface",
      },
      renderer: "native",
      displayUrl: "https://example.com/",
      title: "First target",
      loading: false,
      control: "human",
      canNavigate: true,
      canReload: true,
      disabledReason: null,
    },
    { navigate: firstReload, reload: firstReload },
  );
  // The target and registry stay the same; only the controller prop changes.
  const second = createBrowserController(
    { ...first.controller.getSnapshot(), title: "Second target" },
    { navigate: secondReload, reload: secondReload },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      first.dispose();
      second.dispose();
      registry.dispose();
    },
  };
  await using screen = await render(
    <PublicBrowserExtensionSurface
      registry={registry}
      controller={first.controller}
      ActionButton={FixtureActionButton}
    />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "First target", exact: true }));
  expect(firstReload).toHaveBeenCalledTimes(1);
  await act(() => first.dispose());
  await expect
    .element(screen.getByRole("button", { name: "First target", exact: true }))
    .toBeDisabled();
  await screen.rerender(
    <PublicBrowserExtensionSurface
      registry={registry}
      controller={second.controller}
      ActionButton={FixtureActionButton}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Second target", exact: true }))
    .toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Second target", exact: true }));
  expect(secondReload).toHaveBeenCalledTimes(1);
  expect(firstReload).toHaveBeenCalledTimes(1);
  await act(() =>
    second.publish({ ...second.controller.getSnapshot(), title: "Updated second target" }),
  );
  await act(() =>
    first.publish({ ...first.controller.getSnapshot(), title: "Detached first target" }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Updated second target", exact: true }))
    .toBeEnabled();
});

it("isolates a failing browser contribution from the host navigation and stop controls", async () => {
  const release: UiPluginRelease = {
    ...browserActionRelease(),
    contributions: [{ localId: "broken", kind: "browser.toolbar", order: 0 }],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [
        {
          localId: "broken",
          kind: "browser.toolbar",
          Component: () => {
            throw new Error("broken browser fixture");
          },
        },
      ],
    },
  });
  const owner = createBrowserController(
    {
      target: {
        environmentId: "error-environment",
        threadId: "error-thread",
        tabId: "error-tab",
        generation: "error-surface",
      },
      renderer: "native",
      displayUrl: "https://example.com/",
      title: "Example",
      loading: true,
      control: "human",
      canNavigate: true,
      canReload: true,
      disabledReason: null,
    },
    {
      navigate: async () => ({ status: "dispatched" }),
      reload: async () => ({ status: "dispatched" }),
    },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  using _errors = { [Symbol.dispose]: () => errors.mockRestore() };
  const stop = vi.fn();
  function ErrorFixture({ extensions }: { readonly extensions: boolean }) {
    const input = useRef<HTMLInputElement | null>(null);
    return (
      <PreviewChromeRow
        url="https://example.com/"
        loading
        canGoBack
        canGoForward
        refreshDisabled={false}
        urlInputRef={input}
        onBack={() => {}}
        onForward={() => {}}
        onRefresh={() => {}}
        onStopLoading={stop}
        onSubmit={() => {}}
        onPictureInPicture={() => {}}
        extensionActions={
          extensions ? (
            <PublicBrowserExtensionSurface
              registry={registry}
              controller={owner.controller}
              ActionButton={FixtureActionButton}
            />
          ) : null
        }
      />
    );
  }
  await using screen = await render(<ErrorFixture extensions={false} />);
  const addressBar = screen.getByRole("textbox").element();
  const addressBarWidth = addressBar.getBoundingClientRect().width;
  await screen.rerender(<ErrorFixture extensions />);
  expect(addressBar.getBoundingClientRect().width).toBe(addressBarWidth);
  await userEvent.click(screen.getByRole("button", { name: "Stop", exact: true }));
  expect(stop).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Float preview over chat" }))
    .toBeVisible();
  expect(registry.getSnapshot().browserToolbar).toEqual([]);
  expect(registry.getSnapshot().diagnostics).toEqual([
    expect.objectContaining({ stage: "render" }),
  ]);
});
