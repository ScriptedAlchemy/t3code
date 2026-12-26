import { createPreviewStreamClient } from "@t3tools/client-runtime/preview/server-browser-stream";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { browserHostOriginPolicy } from "@t3tools/plugin-api/browser-host-policy";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { browserActionRelease } from "@t3tools/plugin-browser-action/release";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  BrowserParts,
  useBrowserController,
  type BrowserController,
  type BrowserSnapshot,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { StrictMode, useRef, useState } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { BrowserExtensionSurface } from "~/components/preview/BrowserExtensionSurface";
import { PreviewChromeRow } from "~/components/preview/PreviewChromeRow";
import { PreviewMoreMenu, type PreviewMoreMenuActions } from "~/components/preview/PreviewMoreMenu";
import { previewBridge } from "~/components/preview/previewBridge";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { loadHostRemote } from "~/federation/host";
import { composeUiPlugins } from "~/federation/uiPlugins";
import {
  applyPreviewDesktopState,
  reconcilePreviewServerSessions,
  useThreadPreviewState,
} from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, fakeTimers, render, stubGlobal } from "./render";
import { accessibleName, pressKeys } from "./browserActions";
import { within } from "@testing-library/dom";

const threadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("browser-toolbar-fixture"),
};
const address = "https://example.com/federated-browser";
const noop = () => {};
const moreActions: PreviewMoreMenuActions = {
  hardReload: noop,
  setColorScheme: noop,
  zoomIn: noop,
  zoomOut: noop,
  resetZoom: noop,
  clearCookies: noop,
  clearCache: noop,
};
const desktop: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "toolbar-tab",
  runtime: "desktop",
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  canGoBack: true,
  canGoForward: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function Chrome({
  visible,
  loading,
  stream,
  streamControl = "agent",
  panelContainer = null,
  onStop,
  onFloat,
  onSubmit,
}: {
  visible: boolean;
  loading: boolean;
  stream: ServerBrowserHandle;
  streamControl?: BrowserSnapshot["control"];
  panelContainer?: HTMLDivElement | null;
  onStop: () => void;
  onFloat: () => void;
  onSubmit: (url: string) => void;
}) {
  const state = useThreadPreviewState(threadRef);
  const session = state.sessions[desktop.tabId];
  const inputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef(stream);
  const streamed = session?.runtime === "server";
  return (
    <PreviewChromeRow
      url=""
      loading={loading}
      canGoBack
      canGoForward={false}
      refreshDisabled={false}
      urlInputRef={inputRef}
      onBack={noop}
      onForward={noop}
      onRefresh={noop}
      onStopLoading={onStop}
      onSubmit={onSubmit}
      onOpenInBrowser={noop}
      onPickElement={streamed ? undefined : noop}
      onCapture={streamed ? undefined : noop}
      onPictureInPicture={onFloat}
      trailingActions={
        <PreviewMoreMenu
          enabled
          actions={moreActions}
          zoomFactor={1}
          colorScheme="system"
          deviceToolbarVisible={false}
          onToggleDeviceToolbar={noop}
          nativePictureInPicture={false}
          profileName={undefined}
        />
      }
      extensionActions={
        session ? (
          <BrowserExtensionSurface
            panelContainer={panelContainer}
            threadRef={threadRef}
            session={session}
            serverEpoch={state.serverEpoch}
            desktopOverlay={state.desktopByTabId[session.tabId] ?? null}
            renderer={streamed ? "streamed" : "native"}
            streamControl={streamControl}
            followActiveTab
            visible={visible}
            serverSurfaceRef={streamRef}
            onNavigate={() => {}}
          />
        ) : null
      }
    />
  );
}

const sibling = {
  ...browserActionRelease,
  pluginId: "t3/browser-toolbar-sibling",
  contributions: [
    { localId: "healthy", kind: "browser.toolbar", order: 20 },
    { localId: "broken", kind: "browser.toolbar", order: 30 },
  ],
} as const;

const siblingModule = {
  uiPlugin: {
    pluginId: sibling.pluginId,
    releaseId: sibling.releaseId,
    hostApiVersion: sibling.hostApiVersion,
    target: "web",
    contributions: [
      {
        localId: "healthy",
        kind: "browser.toolbar",
        Component: () =>
          useBrowserController().snapshot.renderer === "streamed" ? (
            <span>Other extension</span>
          ) : null,
      },
      {
        localId: "broken",
        kind: "browser.toolbar",
        Component: () => {
          throw new Error("Test toolbar render failure");
        },
      },
    ],
  } satisfies UiPlugin,
};

function expectToolbarFits(panel: HTMLElement, input: HTMLInputElement, ...controls: Element[]) {
  const { left, right, top, bottom } = panel.getBoundingClientRect();
  expect(panel.scrollWidth).toBe(panel.clientWidth);
  const font = getComputedStyle(input);
  const canvas = document.createElement("canvas").getContext("2d")!;
  canvas.font = font.font;
  expect(
    input.clientWidth - parseFloat(font.paddingLeft) - parseFloat(font.paddingRight),
  ).toBeGreaterThanOrEqual(canvas.measureText(input.placeholder).width);
  for (const control of controls) {
    const bounds = control.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(control);
    expect(bounds.left).toBeGreaterThanOrEqual(left);
    expect(bounds.right).toBeLessThanOrEqual(right);
    expect(bounds.top).toBeGreaterThanOrEqual(top);
    expect(bounds.bottom).toBeLessThanOrEqual(bottom);
    expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(bounds.right);
    for (
      let parent = control.parentElement;
      parent && panel.contains(parent);
      parent = parent.parentElement
    ) {
      expect(parent.scrollWidth).toBe(parent.clientWidth);
    }
  }
}

it("runs emitted toolbar actions on the live preview route and revokes them when withdrawn", async () => {
  if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
  const native = {
    navigate: rs.mocked(previewBridge.navigate),
    refresh: rs.mocked(previewBridge.refresh),
  };
  createTestFederationHost();
  using _environment = installFakeEnvironment([]);
  reconcilePreviewServerSessions(threadRef, {
    serverEpoch: "desktop",
    revision: 1,
    sessions: [desktop],
  });
  applyPreviewDesktopState(threadRef, desktop.tabId, {
    viewerSize: null,
    hasWebContents: true,
    navStatus: desktop.navStatus,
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
  });
  const stream = {
    navigate: rs.fn((_url: string) => true),
    reload: rs.fn(() => true),
    withControl: rs.fn<ServerBrowserHandle["withControl"]>(async (signal, run) => {
      return !signal.aborted && run();
    }),
    history: () => {},
    stopLoading: () => {},
    viewport: () => {},
    canvas: () => null,
  } satisfies ServerBrowserHandle;
  const onStop = rs.fn();
  const onFloat = rs.fn();
  const onSubmit = rs.fn();
  const view = (visible = true, loading = false) => (
    <AppAtomRegistryProvider>
      <div data-right-panel-surface-content>
        <Chrome
          visible={visible}
          loading={loading}
          stream={stream}
          onStop={onStop}
          onFloat={onFloat}
          onSubmit={onSubmit}
        />
      </div>
    </AppAtomRegistryProvider>
  );
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 780);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const panel = document.createElement("div");
  panel.dataset.previewPanelMode = "inline";
  panel.style.width = "480px";
  await using screen = await render(view(), { container: panel });
  const url = screen.getByRole("textbox", { name: "Search or enter URL" });
  const input = within(screen.container).getByRole("textbox", {
    name: accessibleName("Search or enter URL", false),
  }) as HTMLInputElement;
  const open = screen.getByRole("button", { name: "Open test page" });
  const reload = screen.getByRole("button", { name: "Reload test page" });
  const status = screen.getByRole("status");
  await expect.element(open).not.toBeAttached();
  const nativeRowHeight = input.form!.getBoundingClientRect().height;
  expectToolbarFits(panel, input);

  const fixture = await loadHostRemote<{ readRetainedController(): BrowserController | null }>({
    ...browserActionRelease.artifacts.web,
  });
  const retained = () => {
    const controller = fixture.readRetainedController();
    if (!controller) throw new Error("The emitted toolbar did not receive a controller.");
    return controller;
  };
  const consoleError = rs.spyOn(console, "error").mockImplementation(() => {});
  using _console = { [Symbol.dispose]: () => consoleError.mockRestore() };
  const install = await act(() =>
    composeUiPlugins(
      {
        format: 1,
        plugins: [browserActionRelease, sibling].map((release) => ({ release, enabled: true })),
      },
      (release) =>
        release.pluginId === sibling.pluginId
          ? Promise.resolve(siblingModule)
          : loadHostRemote(release.artifacts.web),
    ),
  );
  using _plugins = { [Symbol.dispose]: () => install.dispose() };
  await expect.element(open).toBeEnabled();
  const runtimeTab = previewRuntimeTabId(threadRef, "desktop", desktop.tabId);
  await url.fill(address);
  await pressKeys("{Enter}");
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(address);
  await open.click();
  await expect.element(status).toContainText("Sent");
  expect(native.navigate).toHaveBeenCalledExactlyOnceWith(runtimeTab, address);
  expect(stream.navigate).not.toHaveBeenCalled();
  await pressKeys("{Tab}");
  await expect.element(reload).toBeFocused();
  await pressKeys("{Enter}");
  expect(native.refresh).toHaveBeenCalledExactlyOnceWith(runtimeTab);
  expectToolbarFits(
    panel,
    input,
    within(screen.container).getByRole("button", { name: accessibleName("Open test page", false) }),
    within(screen.container).getByRole("button", {
      name: accessibleName("Reload test page", false),
    }),
    within(screen.container).getByRole("status"),
  );

  panel.style.width = "900px";
  expectToolbarFits(
    panel,
    input,
    within(screen.container).getByRole("button", { name: accessibleName("Open test page", false) }),
    within(screen.container).getByRole("button", {
      name: accessibleName("Reload test page", false),
    }),
    within(screen.container).getByRole("status"),
  );
  expect(input.form!.getBoundingClientRect().height).toBe(nativeRowHeight);
  panel.style.width = "480px";
  await screen.rerender(view(true, true));
  const stop = screen.getByRole("button", { name: "Stop", exact: true });
  const float = screen.getByRole("button", { name: "Float preview over chat" });
  expectToolbarFits(
    panel,
    input,
    within(screen.container).getByRole("button", { name: accessibleName("Stop", true) }),
    within(screen.container).getByRole("button", {
      name: accessibleName("Float preview over chat", false),
    }),
  );
  await stop.click();
  await float.click();
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(onFloat).toHaveBeenCalledTimes(1);
  await screen.rerender(view());
  expect(install.registry.getSnapshot().diagnostics).toEqual([
    expect.objectContaining({ pluginId: sibling.pluginId, stage: "render" }),
  ]);

  const oldTab = retained();
  await act(() =>
    reconcilePreviewServerSessions(threadRef, {
      serverEpoch: "stream",
      revision: 1,
      sessions: [{ ...desktop, runtime: "server", headless: true }],
    }),
  );
  expect(await oldTab.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
  const grant = Promise.withResolvers<void>();
  stream.withControl.mockImplementationOnce(async (signal, run) => {
    await grant.promise;
    return !signal.aborted && run();
  });
  await reload.click();
  expect(stream.withControl).toHaveBeenCalledTimes(1);
  expect(stream.reload).not.toHaveBeenCalled();
  grant.resolve();
  await expect.element(status).toContainText("Sent");
  expect(stream.reload).toHaveBeenCalledTimes(1);

  stream.withControl.mockResolvedValueOnce(false);
  await open.click();
  await expect.element(status).toContainText("Couldn’t take control of this page");
  expectToolbarFits(
    panel,
    input,
    within(screen.container).getByRole("button", { name: accessibleName("Open test page", false) }),
    within(screen.container).getByRole("button", {
      name: accessibleName("Reload test page", false),
    }),
    within(screen.container).getByRole("status"),
  );
  expect(stream.navigate).not.toHaveBeenCalled();
  expect(native.navigate).toHaveBeenCalledTimes(1);
  expect(native.refresh).toHaveBeenCalledTimes(1);

  const oldSurface = retained();
  await screen.rerender(view(false));
  await expect.element(reload).not.toBeAttached();
  expectToolbarFits(panel, input);
  expect(input.form!.getBoundingClientRect().height).toBe(nativeRowHeight);
  expect(await oldSurface.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
  await screen.rerender(view(true, true));
  await expect.element(reload).toBeEnabled();

  const oldContribution = retained();
  const nextGrant = Promise.withResolvers<void>();
  stream.withControl.mockImplementationOnce(async (signal, run) => {
    await nextGrant.promise;
    return !signal.aborted && run();
  });
  const queued = oldContribution.actions.navigate(address);
  expect(stream.withControl).toHaveBeenCalledTimes(3);
  await act(() =>
    install.registry.markUnavailable(browserActionRelease.pluginId, new Error("Fixture removed")),
  );
  nextGrant.resolve();
  expect(await queued).toEqual({ status: "refused", reason: "inactive" });
  expect(stream.navigate).not.toHaveBeenCalled();
  expect(await oldContribution.actions.reload()).toEqual({ status: "refused", reason: "inactive" });
  await expect.element(screen.getByText("Other extension")).toBeVisible();
  await expect.element(reload).not.toBeAttached();
});

const actingSibling = {
  ...browserActionRelease,
  pluginId: "t3/browser-feedback-sibling",
  contributions: [{ localId: "reload", kind: "browser.toolbar", order: 20 }],
} as const;

const actingSiblingModule = {
  uiPlugin: {
    pluginId: actingSibling.pluginId,
    releaseId: actingSibling.releaseId,
    hostApiVersion: actingSibling.hostApiVersion,
    target: "web",
    contributions: [
      {
        localId: "reload",
        kind: "browser.toolbar",
        Component: () => {
          const { actions } = useBrowserController();
          return (
            <BrowserParts.ActionButton onClick={() => void actions.reload()}>
              Sibling reload
            </BrowserParts.ActionButton>
          );
        },
      },
    ],
  } satisfies UiPlugin,
};

it("shows action feedback only while it describes the contribution's current preview", async () => {
  if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
  const native = {
    navigate: rs.mocked(previewBridge.navigate),
    refresh: rs.mocked(previewBridge.refresh),
  };
  createTestFederationHost();
  using _environment = installFakeEnvironment([]);
  await act(() =>
    reconcilePreviewServerSessions(threadRef, {
      serverEpoch: "feedback",
      revision: 1,
      sessions: [desktop],
    }),
  );
  const overlay: Parameters<typeof applyPreviewDesktopState>[2] = {
    viewerSize: null,
    hasWebContents: true,
    navStatus: desktop.navStatus,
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
  const setOverlay = (patch: Partial<typeof overlay>) =>
    act(() => applyPreviewDesktopState(threadRef, desktop.tabId, { ...overlay, ...patch }));
  await setOverlay({});
  let grant = Promise.withResolvers<boolean>();
  const stream = {
    navigate: rs.fn((_url: string) => true),
    reload: rs.fn(() => true),
    withControl: rs.fn<ServerBrowserHandle["withControl"]>(async () => grant.promise),
    history: () => {},
    stopLoading: () => {},
    viewport: () => {},
    canvas: () => null,
  } satisfies ServerBrowserHandle;
  const view = (streamControl: BrowserSnapshot["control"] = "agent") => (
    <StrictMode>
      <AppAtomRegistryProvider>
        <Chrome
          visible
          loading={false}
          stream={stream}
          streamControl={streamControl}
          onStop={noop}
          onFloat={noop}
          onSubmit={noop}
        />
      </AppAtomRegistryProvider>
    </StrictMode>
  );
  const panel = document.createElement("div");
  panel.dataset.previewPanelMode = "inline";
  panel.style.width = "480px";
  await using screen = await render(view(), { container: panel });
  const consoleError = rs.spyOn(console, "error").mockImplementation(() => {});
  using _console = { [Symbol.dispose]: () => consoleError.mockRestore() };
  const fixture = await loadHostRemote<{ readRetainedController(): BrowserController | null }>({
    ...browserActionRelease.artifacts.web,
  });
  const retained = () => fixture.readRetainedController()!;
  const installs: Array<{ dispose(): void }> = [];
  using _plugins = { [Symbol.dispose]: () => installs.forEach((install) => install.dispose()) };
  const install = async () => {
    const next = await act(() =>
      composeUiPlugins(
        {
          format: 1,
          plugins: [browserActionRelease, actingSibling].map((release) => ({
            release,
            enabled: true,
          })),
        },
        (release) =>
          release.pluginId === actingSibling.pluginId
            ? Promise.resolve(actingSiblingModule)
            : loadHostRemote(release.artifacts.web),
      ),
    );
    installs.push(next);
    return next.registry;
  };
  let registry = await install();
  const open = screen.getByRole("button", { name: "Open test page" });
  const siblingReload = screen.getByRole("button", { name: "Sibling reload" });
  const status = screen.getByRole("status");
  const sent = async () => {
    await open.click();
    await expect.element(status).toContainText("Sent");
  };
  const siblingFails = async () => {
    native.refresh.mockRejectedValueOnce(new Error("Renderer crashed"));
    await siblingReload.click();
    await expect.element(status).toContainText("Browser action failed");
  };
  const held = () => {
    const navigation = Promise.withResolvers<void>();
    native.navigate.mockImplementationOnce(() => navigation.promise);
    return navigation;
  };

  // A new title or address is not a new context; control, loading and availability are.
  await sent();
  await setOverlay({ navStatus: { _tag: "Success", url: address, title: "Federated" } });
  await expect.element(status).toContainText("Sent");
  await setOverlay({ controller: "agent" });
  await expect.element(status).not.toBeAttached();
  await setOverlay({});
  await sent();
  await setOverlay({ loading: true });
  await expect.element(status).not.toBeAttached();
  await setOverlay({});

  // An action that outlived another party's control cannot replace newer feedback.
  let navigation = held();
  let pending = retained().actions.navigate(address);
  await setOverlay({ controller: "agent" });
  await setOverlay({});
  await siblingFails();
  navigation.resolve();
  expect(await act(() => pending)).toEqual({ status: "dispatched" });
  await expect.element(status).toContainText("Browser action failed");

  await setOverlay({ controller: "agent" });
  const agent = retained().getSnapshot();
  navigation = held();
  pending = retained().actions.navigate(address);
  await setOverlay({ loading: true });
  expect(retained().getSnapshot()).toEqual({ ...agent, control: "human", loading: true });
  navigation.resolve();
  expect(await act(() => pending)).toEqual({ status: "dispatched" });
  await expect.element(status).toContainText("Sent");

  await setOverlay({ controller: "agent" });
  navigation = held();
  pending = retained().actions.navigate(address);
  await setOverlay({});
  expect(retained().getSnapshot()).toEqual({ ...agent, control: "human" });
  await setOverlay({ controller: "agent" });
  expect(retained().getSnapshot()).toEqual(agent);
  await siblingFails();
  navigation.resolve();
  expect(await act(() => pending)).toEqual({ status: "dispatched" });
  await expect.element(status).toContainText("Browser action failed");
  await setOverlay({});

  // A replacement installation reuses instance numbers but not the old feedback.
  const instances = (snapshot = registry.getSnapshot()) =>
    snapshot.browserToolbar.map((entry) => entry.instanceId);
  const previous = instances();
  navigation = held();
  pending = retained().actions.navigate(address);
  registry = await install();
  expect(instances()).toEqual(previous);
  await expect.element(open).toBeEnabled();
  await expect.element(status).not.toBeAttached();
  navigation.resolve();
  expect(await act(() => pending)).toEqual({ status: "dispatched" });
  await expect.element(status).not.toBeAttached();

  // Withdrawing one contribution keeps a sibling's feedback, and its retained actions stay silent.
  await siblingFails();
  const withdrawn = retained();
  await act(() =>
    registry.markUnavailable(browserActionRelease.pluginId, new Error("Fixture removed")),
  );
  await expect.element(open).not.toBeAttached();
  await expect.element(status).toContainText("Browser action failed");
  expect(await act(() => withdrawn.actions.reload())).toEqual({
    status: "refused",
    reason: "inactive",
  });
  await expect.element(status).toContainText("Browser action failed");

  // Feedback leaves with the contribution that produced it.
  registry = await install();
  await siblingFails();
  await act(() => registry.markUnavailable(actingSibling.pluginId, new Error("Sibling removed")));
  await expect.element(status).not.toBeAttached();
  await expect.element(open).toBeEnabled();

  // A new tab lifetime starts clean, and a refusal that outlived its control is not shown.
  await sent();
  await act(() =>
    reconcilePreviewServerSessions(threadRef, {
      serverEpoch: "feedback-stream",
      revision: 1,
      sessions: [{ ...desktop, runtime: "server", headless: true }],
    }),
  );
  await expect.element(open).toBeEnabled();
  await expect.element(status).not.toBeAttached();
  const refused = retained().actions.reload();
  expect(stream.withControl).toHaveBeenCalledTimes(1);
  await screen.rerender(view("other"));
  grant.resolve(false);
  expect(await act(() => refused)).toEqual({ status: "refused", reason: "not-controlling" });
  await expect.element(status).not.toBeAttached();
  grant = Promise.withResolvers<boolean>();
  const shown = retained().actions.reload();
  grant.resolve(false);
  expect(await act(() => shown)).toEqual({ status: "refused", reason: "not-controlling" });
  await expect.element(status).toContainText("Couldn’t take control of this page");
});

it.each(["navigate", "reload"] as const)(
  "keeps streamed %s control feedback tied to the observed load",
  async (action) => {
    createTestFederationHost();
    using _environment = installFakeEnvironment([]);
    const serverEpoch = `stream-loading-${action}`;
    const otherAddress = "https://example.org/agent-navigation";
    const loading = { _tag: "Loading", url: otherAddress, title: "" } as const;
    const loaded = { _tag: "Success", url: otherAddress, title: "Agent page" } as const;
    let revision = 0;
    const publish = (navStatus: PreviewSessionSnapshot["navStatus"]) =>
      act(() =>
        reconcilePreviewServerSessions(threadRef, {
          serverEpoch,
          revision: ++revision,
          sessions: [{ ...desktop, runtime: "server", headless: true, navStatus }],
        }),
      );
    await publish(desktop.navStatus);

    const sent: string[] = [];
    const socket = new EventTarget();
    const wire = Object.assign(socket, {
      readyState: WebSocket.OPEN,
      send: (message: string) => sent.push(message),
      close: noop,
    });
    const client = (() => {
      using _socket = stubGlobal(
        "WebSocket",
        rs.fn(function () {
          return wire;
        }),
      );
      return createPreviewStreamClient(
        {
          access: {
            httpBase: "http://preview.test/api/preview-stream",
            wsBase: "ws://preview.test/api/preview-stream",
            query: {},
            credentials: true,
          },
          threadId: threadRef.threadId,
          tabId: desktop.tabId,
          maxWidth: 480,
          maxHeight: 360,
        },
        {
          onFrame: noop,
          onControl: noop,
          onViewport: noop,
          onConnectedChange: noop,
          onUnauthorized: noop,
        },
      );
    })();
    using _client = { [Symbol.dispose]: client.stop };
    const control = (controller: "agent" | "you") =>
      wire.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "control",
            controller,
            canOperate: true,
            generation: 1,
            dialog: null,
          }),
        }),
      );
    control("agent");
    const stream: ServerBrowserHandle = {
      navigate: (url) => client.send({ type: "navigate", url }),
      reload: () => client.send({ type: "reload" }),
      withControl: client.withControl,
      history: noop,
      stopLoading: noop,
      viewport: noop,
      canvas: () => null,
    };
    const panel = document.createElement("div");
    panel.dataset.previewPanelMode = "inline";
    panel.style.width = "480px";
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Chrome
          visible
          loading={false}
          stream={stream}
          onStop={noop}
          onFloat={noop}
          onSubmit={noop}
        />
      </AppAtomRegistryProvider>,
      { container: panel },
    );
    const fixture = await loadHostRemote<{ readRetainedController(): BrowserController | null }>({
      ...browserActionRelease.artifacts.web,
    });
    const installation = await act(() =>
      composeUiPlugins(
        { format: 1, plugins: [{ release: browserActionRelease, enabled: true }] },
        (release) => loadHostRemote(release.artifacts.web),
      ),
    );
    using _plugins = { [Symbol.dispose]: () => installation.dispose() };
    const controller = fixture.readRetainedController();
    if (!controller) throw new Error("The emitted toolbar did not receive a controller.");
    const actionState = () => {
      const { title: _title, displayUrl: _displayUrl, ...state } = controller.getSnapshot();
      return state;
    };
    const start = actionState();
    expect(start).toMatchObject({
      renderer: "streamed",
      control: "agent",
      loading: false,
      canNavigate: true,
      canReload: true,
      disabledReason: null,
    });
    const status = () => panel.querySelector('[role="status"]')?.textContent;
    const refused = { status: "refused", reason: "not-controlling" } as const;
    const takeControl = JSON.stringify({ type: "takeControl" });
    using _timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const request = () => {
      sent.length = 0;
      const pending =
        action === "navigate" ? controller.actions.navigate(address) : controller.actions.reload();
      expect(sent).toEqual([takeControl]);
      return pending;
    };
    const expire = async (pending: Promise<unknown>) => {
      const result = await act(async () => {
        await rs.advanceTimersByTimeAsync(3_000);
        return pending;
      });
      expect(result).toEqual(refused);
      expect(sent).toEqual([takeControl]);
    };
    const publishAgentLoad = async () => {
      await publish(loading);
      expect(actionState()).toEqual({ ...start, loading: true });
      await publish(loaded);
      expect(actionState()).toEqual(start);
    };

    await expire(request());
    expect(status()).toBe("Couldn’t take control of this page");
    await publishAgentLoad();
    expect(status()).toBeUndefined();

    const delayed = request();
    await publishAgentLoad();
    expect(await act(() => controller.actions.navigate("invalid"))).toEqual({
      status: "refused",
      reason: "invalid-url",
    });
    expect(status()).toBe("That address can't be opened");
    await expire(delayed);
    expect(status()).toBe("That address can't be opened");

    await publish(loading);
    expect(actionState()).toEqual({ ...start, loading: true });
    const beforeFinish = request();
    await publish(loaded);
    expect(actionState()).toEqual(start);
    await expire(beforeFinish);
    expect(status()).toBeUndefined();

    const afterTitle = request();
    await publish({ ...loaded, url: `${otherAddress}#anchor`, title: "New title" });
    expect(actionState()).toEqual(start);
    await expire(afterTitle);
    expect(status()).toBe("Couldn’t take control of this page");

    const granted = request();
    await publishAgentLoad();
    expect(
      await act(() => {
        control("you");
        return granted;
      }),
    ).toEqual({ status: "dispatched" });
    expect(status()).toBe("Sent");
    expect(sent).toEqual([
      takeControl,
      JSON.stringify(
        action === "navigate" ? { type: "navigate", url: address } : { type: "reload" },
      ),
    ]);
  },
);

it.each([
  { runtime: "desktop", transition: "load" },
  { runtime: "desktop", transition: "matching-loading" },
  { runtime: "desktop", transition: "other-loading" },
  { runtime: "desktop", transition: "matching-loaded" },
  { runtime: "desktop", transition: "other-loaded" },
  { runtime: "server", transition: "load" },
  { runtime: "server", transition: "matching-loading" },
  { runtime: "server", transition: "load-and-reset" },
  { runtime: "server", transition: "stop" },
] as const)(
  "reports delayed $runtime action feedback according to the preview transition ($transition)",
  async ({ runtime, transition }) => {
    if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
    createTestFederationHost();
    using _environment = installFakeEnvironment([]);
    const serverEpoch = `availability-${runtime}-${transition}`;
    const session = runtime === "desktop" ? desktop : { ...desktop, runtime, headless: true };
    const idle = { _tag: "Idle" } as const;
    let revision = 0;
    const publish = (navStatus: PreviewSessionSnapshot["navStatus"]) =>
      act(() => {
        reconcilePreviewServerSessions(threadRef, {
          serverEpoch,
          revision: ++revision,
          sessions: [{ ...session, navStatus }],
        });
        if (runtime === "desktop") {
          applyPreviewDesktopState(threadRef, session.tabId, {
            viewerSize: null,
            hasWebContents: true,
            navStatus,
            canGoBack: true,
            canGoForward: false,
            loading: navStatus._tag === "Loading",
            zoomFactor: 1,
            pictureInPicture: false,
            colorScheme: "system",
            audioMuted: false,
            audible: false,
            controller: "human",
            favicon: null,
          });
        }
      });
    const stopsLoading = transition === "stop";
    const alreadyLoaded = transition.endsWith("-loaded");
    await publish(
      stopsLoading
        ? { _tag: "Loading", url: address, title: "" }
        : alreadyLoaded
          ? desktop.navStatus
          : idle,
    );
    const stream = {
      navigate: rs.fn((_url: string) => true),
      reload: rs.fn(() => true),
      withControl: rs.fn<ServerBrowserHandle["withControl"]>().mockResolvedValue(false),
      history: noop,
      stopLoading: noop,
      viewport: noop,
      canvas: () => null,
    } satisfies ServerBrowserHandle;
    const panel = document.createElement("div");
    panel.dataset.previewPanelMode = "inline";
    panel.style.width = "480px";
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Chrome
          visible
          loading={false}
          stream={stream}
          onStop={noop}
          onFloat={noop}
          onSubmit={noop}
        />
      </AppAtomRegistryProvider>,
      { container: panel },
    );
    const fixture = await loadHostRemote<{ readRetainedController(): BrowserController | null }>({
      ...browserActionRelease.artifacts.web,
    });
    const installation = await act(() =>
      composeUiPlugins(
        { format: 1, plugins: [{ release: browserActionRelease, enabled: true }] },
        (release) => loadHostRemote(release.artifacts.web),
      ),
    );
    using _plugins = { [Symbol.dispose]: () => installation.dispose() };
    const open = screen.getByRole("button", { name: "Open test page" });
    const reload = screen.getByRole("button", { name: "Reload test page" });
    const status = screen.getByRole("status");
    await expect.element(open).toBeEnabled();
    const controller = fixture.readRetainedController();
    if (!controller) throw new Error("The emitted toolbar did not receive a controller.");
    const actionState = () => {
      const { title: _title, displayUrl: _displayUrl, ...state } = controller.getSnapshot();
      return state;
    };
    const start = actionState();
    expect(start).toMatchObject({
      control: runtime === "desktop" ? "human" : "agent",
      loading: stopsLoading,
      canNavigate: true,
      canReload: stopsLoading || alreadyLoaded,
      disabledReason: null,
    });

    if (stopsLoading) {
      await expect.element(reload).toBeEnabled();
      stream.withControl.mockImplementationOnce(
        (signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(false), { once: true });
          }),
      );
      const pending = controller.actions.reload();
      expect(stream.withControl).toHaveBeenCalledTimes(1);
      await publish(idle);
      await expect.element(reload).toBeDisabled();
      expect(actionState()).toEqual({ ...start, loading: false, canReload: false });
      expect(await act(() => pending)).toEqual({ status: "refused", reason: "unavailable" });
      expect(stream.reload).not.toHaveBeenCalled();
      await expect.element(status).not.toBeAttached();
      return;
    }

    if (alreadyLoaded) await expect.element(reload).toBeEnabled();
    else await expect.element(reload).toBeDisabled();
    const navigation = Promise.withResolvers<void>();
    const grant = Promise.withResolvers<boolean>();
    const navigate = rs.mocked(previewBridge.navigate);
    if (runtime === "desktop") navigate.mockReturnValueOnce(navigation.promise);
    else stream.withControl.mockReturnValueOnce(grant.promise);
    const pending = controller.actions.navigate(address);
    if (runtime === "desktop") {
      expect(navigate).toHaveBeenLastCalledWith(
        previewRuntimeTabId(threadRef, serverEpoch, session.tabId),
        address,
      );
    } else {
      expect(stream.withControl).toHaveBeenCalledTimes(1);
    }

    const matchingLoad = transition === "matching-loading" || transition === "matching-loaded";
    const beginsLoading = matchingLoad || transition.startsWith("other-");
    await publish(
      beginsLoading
        ? {
            _tag: "Loading",
            url: matchingLoad ? address : "https://example.org/other-navigation",
            title: "",
          }
        : desktop.navStatus,
    );
    await expect.element(reload).toBeEnabled();
    expect(actionState()).toEqual({ ...start, loading: beginsLoading, canReload: true });
    if (transition === "load-and-reset") {
      await publish(idle);
      await expect.element(reload).toBeDisabled();
      expect(actionState()).toEqual(start);
    }

    if (runtime === "desktop" && matchingLoad) {
      await expect.element(status).not.toBeAttached();
      const outcome = await act(() => {
        navigation.resolve();
        return pending;
      });
      expect(outcome).toEqual({ status: "dispatched" });
      await expect.element(status).toContainText("Sent");
    } else if (runtime === "desktop") {
      await reload.click();
      await expect.element(status).toContainText("Sent");
      const outcome = await act(() => {
        navigation.reject(new Error("Renderer crashed"));
        return pending;
      });
      expect(outcome).toEqual({ status: "failed" });
      await expect.element(status).toContainText("Sent");
    } else {
      const outcome = await act(() => {
        grant.resolve(false);
        return pending;
      });
      expect(outcome).toEqual({ status: "refused", reason: "not-controlling" });
      expect(stream.navigate).not.toHaveBeenCalled();
      await expect.element(status).not.toBeAttached();
      await open.click();
      await expect.element(status).toContainText("Couldn’t take control of this page");
    }
  },
);

const extensionSlots = {
  ...browserActionRelease,
  pluginId: "t3/browser-extension-slots",
  contributions: [
    { localId: "menu", kind: "browser.menu", order: 0 },
    { localId: "panel", kind: "browser.panel", order: 0 },
    { localId: "broken-menu", kind: "browser.menu", order: 20 },
    { localId: "broken-panel", kind: "browser.panel", order: 20 },
  ],
} as const;
const readPage = { localId: "read", scope: "thread", access: "read", version: "1" } as const;
const slotFeature = {
  pluginId: extensionSlots.pluginId,
  releaseId: extensionSlots.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
};
const slotScope = { ...threadRef, projectId: PROJECT_ID };

function useSlotClient() {
  const client = useFeatureClient();
  const own = client.availability(slotFeature, readPage, slotScope);
  const other = client.availability(slotFeature, readPage, {
    ...slotScope,
    threadId: "another-thread",
  });
  return own.available && !other.available && other.code === "invalid-scope";
}

function ScopedMenuAction() {
  const scoped = useSlotClient();
  const { actions, snapshot } = useBrowserController();
  return (
    <BrowserParts.ActionButton disabled={!snapshot.canReload} onClick={() => void actions.reload()}>
      {scoped ? "Scoped menu action" : "Missing menu scope"}
    </BrowserParts.ActionButton>
  );
}

function ScopedPanel() {
  return <p>{useSlotClient() ? "Scoped panel" : "Missing panel scope"}</p>;
}

function BrokenSlot(): never {
  throw new Error("Test browser extension slot render failure");
}

const extensionSlotsModule = {
  uiPlugin: {
    ...extensionSlots,
    target: "web",
    contributions: [
      { localId: "menu", kind: "browser.menu", Component: ScopedMenuAction },
      { localId: "panel", kind: "browser.panel", Component: ScopedPanel },
      { localId: "broken-menu", kind: "browser.menu", Component: BrokenSlot },
      { localId: "broken-panel", kind: "browser.panel", Component: BrokenSlot },
    ],
  } satisfies UiPlugin,
};

it.each(["desktop", "server"] as const)(
  "composes the emitted menu and panel on a %s preview",
  async (runtime) => {
    if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
    const nativeReload = rs.mocked(previewBridge.refresh);
    createTestFederationHost();
    using _environment = installFakeEnvironment([threadWithHistory(threadRef.threadId, 1)], {
      featurePlugins: [
        { ...slotFeature, generation: "active", available: true, operations: [readPage] },
      ],
    });
    const serverEpoch = "slots-" + runtime;
    const session = runtime === "desktop" ? desktop : { ...desktop, runtime, headless: true };
    let revision = 0;
    const showPage = (navStatus: PreviewSessionSnapshot["navStatus"]) =>
      act(() => {
        reconcilePreviewServerSessions(threadRef, {
          serverEpoch,
          revision: ++revision,
          sessions: [{ ...session, navStatus }],
        });
        if (runtime === "desktop") {
          applyPreviewDesktopState(threadRef, session.tabId, {
            viewerSize: null,
            hasWebContents: true,
            navStatus,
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
          });
        }
      });
    await showPage({ _tag: "Idle" });

    const stream = {
      navigate: rs.fn((_url: string) => true),
      reload: rs.fn(() => true),
      withControl: rs.fn<ServerBrowserHandle["withControl"]>(async (signal, run) => {
        return !signal.aborted && run();
      }),
      history: noop,
      stopLoading: noop,
      viewport: noop,
      canvas: () => null,
    } satisfies ServerBrowserHandle;
    const onSubmit = rs.fn();
    function PreviewWithPanels() {
      const [panelContainer, setPanelContainer] = useState<HTMLDivElement | null>(null);
      return (
        <>
          <Chrome
            visible
            loading={false}
            stream={stream}
            panelContainer={panelContainer}
            onStop={noop}
            onFloat={noop}
            onSubmit={onSubmit}
          />
          <div ref={setPanelContainer} data-testid="extension-panel-outlet" />
        </>
      );
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <PreviewWithPanels />
      </AppAtomRegistryProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Browser extensions" });
    const panel = page.getByRole("region", { name: "Browser extension panels" });
    const status = screen.getByRole("status");
    const reload = page.getByRole("menuitem", { name: "Reload test page" });
    const scopedAction = page.getByRole("menuitem", { name: "Scoped menu action" });
    const install = (enabled: boolean) =>
      act(() =>
        composeUiPlugins(
          {
            format: 1,
            plugins: enabled
              ? [
                  { release: browserActionRelease, enabled },
                  { release: extensionSlots, enabled },
                ]
              : [{ release: browserActionRelease, enabled }],
          },
          (release) =>
            release.pluginId === extensionSlots.pluginId
              ? Promise.resolve(extensionSlotsModule)
              : loadHostRemote(release.artifacts.web),
        ),
      );
    using _disabled = { [Symbol.dispose]: (await install(false)).dispose };
    await expect.element(trigger).not.toBeAttached();
    await expect.element(panel).not.toBeAttached();

    const consoleError = rs.spyOn(console, "error").mockImplementation(() => {});
    using _console = { [Symbol.dispose]: () => consoleError.mockRestore() };
    const installed = await install(true);
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };

    await trigger.click();
    await expect.element(reload).toHaveAttribute("aria-disabled", "true");
    expect(nativeReload).not.toHaveBeenCalled();
    expect(stream.withControl).not.toHaveBeenCalled();
    await pressKeys("{Escape}");
    await expect.element(trigger).toBeFocused();

    const focusReload = async () => {
      await pressKeys("{Enter}");
      await expect.element(scopedAction).toBeFocused();
      await pressKeys("{ArrowDown}");
      await expect.element(reload).toBeFocused();
    };
    await showPage(desktop.navStatus);
    await focusReload();
    await pressKeys("{Enter}");
    await expect.element(status).toContainText("Sent");
    await expect.element(trigger).toBeFocused();
    if (runtime === "desktop") {
      expect(nativeReload).toHaveBeenCalledExactlyOnceWith(
        previewRuntimeTabId(threadRef, serverEpoch, session.tabId),
      );
      expect(stream.withControl).not.toHaveBeenCalled();
    } else {
      expect(stream.withControl).toHaveBeenCalledTimes(1);
      expect(stream.reload).toHaveBeenCalledTimes(1);
      expect(nativeReload).not.toHaveBeenCalled();
    }
    expect(onSubmit).not.toHaveBeenCalled();

    const togglePanel = async (name: string) => {
      await focusReload();
      await pressKeys("{ArrowDown}");
      await expect.element(page.getByRole("menuitem", { name })).toBeFocused();
      await pressKeys("{Enter}");
      await expect.element(trigger).toBeFocused();
    };
    await togglePanel("Show extension panels");
    await expect.element(panel).toBeVisible();
    expect(
      within(document.body).getByRole("region", {
        name: accessibleName("Browser extension panels", false),
      }).parentElement,
    ).toBe(within(screen.container).getByTestId("extension-panel-outlet"));
    await expect.element(panel.getByText("Example", { exact: true })).toBeVisible();
    expect(
      Array.from(
        within(document.body).getByRole("region", {
          name: accessibleName("Browser extension panels", false),
        }).children,
        (child) => child.textContent,
      ),
    ).toEqual(["Scoped panel", "Example"]);
    await showPage({ _tag: "Success", url: address, title: "New browser title" });
    await expect.element(panel.getByText("New browser title")).toBeVisible();
    await togglePanel("Hide extension panels");
    await expect.element(panel).not.toBeAttached();
    await togglePanel("Show extension panels");
    await expect.element(panel.getByText("New browser title")).toBeVisible();
    expect(installed.registry.getSnapshot().diagnostics).toEqual(
      expect.arrayContaining(
        ["broken-menu", "broken-panel"].map((localId) =>
          expect.objectContaining({
            contributionId: extensionSlots.pluginId + "/" + localId,
            stage: "render",
          }),
        ),
      ),
    );

    const grant = Promise.withResolvers<void>();
    if (runtime === "server") {
      stream.withControl.mockImplementationOnce(async (signal, run) => {
        await grant.promise;
        return !signal.aborted && run();
      });
      await focusReload();
      await pressKeys("{Enter}");
      expect(stream.withControl).toHaveBeenCalledTimes(2);
      expect(stream.reload).toHaveBeenCalledTimes(1);
    }
    await act(() =>
      installed.registry.markUnavailable(
        browserActionRelease.pluginId,
        new Error("Fixture removed"),
      ),
    );
    await act(() => grant.resolve());
    await expect.element(panel.getByText("New browser title")).not.toBeAttached();
    await expect.element(panel.getByText("Scoped panel")).toBeVisible();
    await expect.element(status).not.toBeAttached();
    await trigger.click();
    await expect.element(scopedAction).toBeVisible();
    await expect.element(reload).not.toBeAttached();
    expect(stream.reload).toHaveBeenCalledTimes(runtime === "server" ? 1 : 0);
  },
);

it.each(["desktop", "server"] as const)(
  "applies the emitted format 29 selection before %s extension navigation",
  async (runtime) => {
    if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
    const nativeNavigate = rs.mocked(previewBridge.navigate);
    createTestFederationHost();
    using _environment = installFakeEnvironment([]);
    const session = runtime === "desktop" ? desktop : { ...desktop, runtime, headless: true };
    const serverEpoch = "deny-" + runtime;
    reconcilePreviewServerSessions(threadRef, { serverEpoch, revision: 1, sessions: [session] });
    if (runtime === "desktop") {
      applyPreviewDesktopState(threadRef, session.tabId, {
        viewerSize: null,
        hasWebContents: true,
        navStatus: session.navStatus,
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
      });
    }

    const stream = {
      navigate: rs.fn((_url: string) => true),
      reload: rs.fn(() => true),
      withControl: rs.fn<ServerBrowserHandle["withControl"]>(
        async (signal, run) => !signal.aborted && run(),
      ),
      history: noop,
      stopLoading: noop,
      viewport: noop,
      canvas: () => null,
    } satisfies ServerBrowserHandle;
    const release = {
      ...browserActionRelease,
      format: 29,
      effectVersion: featureHostCompatibility.effectVersion,
      operations: [],
      artifacts: {
        ...browserActionRelease.artifacts,
        node: { entry: "file:///fixture/mf-manifest.json", expose: "./feature" },
      },
    } satisfies FeaturePluginRelease;
    const selection = { format: 1, plugins: [{ enabled: true, release }] };
    const configured = JSON.stringify(selection);
    const blockedAddress = "https://BLOCKED.example:443/test";
    expect(browserHostOriginPolicy(configured, undefined).denies(blockedAddress)).toBe(true);
    const install = await initializeFederatedFeaturePlugins(undefined, configured);
    using _plugins = { [Symbol.dispose]: install.dispose };
    const emitted = await loadHostRemote<{ readRetainedController(): BrowserController | null }>(
      browserActionRelease.artifacts.web,
    );
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Chrome
          visible
          loading={false}
          stream={stream}
          onStop={noop}
          onFloat={noop}
          onSubmit={noop}
        />
      </AppAtomRegistryProvider>,
    );
    const open = screen.getByRole("button", { name: "Open test page" });
    await expect.element(open).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Browser extensions" })).toBeVisible();
    const controller = emitted.readRetainedController();
    if (!controller) throw new Error("The emitted toolbar did not receive a controller.");
    expect(await controller.actions.navigate(blockedAddress)).toEqual({
      status: "refused",
      reason: "navigation-policy",
    });
    expect(nativeNavigate).not.toHaveBeenCalled();
    expect(stream.withControl).not.toHaveBeenCalled();
    expect(stream.navigate).not.toHaveBeenCalled();

    await open.click();
    await expect.element(screen.getByRole("status")).toContainText("Sent");
    if (runtime === "desktop") {
      expect(nativeNavigate).toHaveBeenCalledExactlyOnceWith(
        previewRuntimeTabId(threadRef, serverEpoch, session.tabId),
        address,
      );
    } else {
      expect(stream.withControl).toHaveBeenCalledOnce();
      expect(stream.navigate).toHaveBeenCalledExactlyOnceWith(address);
    }
  },
);
