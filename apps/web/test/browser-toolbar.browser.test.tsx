import { ThreadId, type PreviewSessionSnapshot } from "@t3tools/contracts";
import { browserActionRelease } from "@t3tools/plugin-browser-action/release";
import type { BrowserController, UiPlugin } from "@t3tools/plugin-api/ui";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { BrowserExtensionSurface } from "~/components/preview/BrowserExtensionSurface";
import { PreviewChromeRow } from "~/components/preview/PreviewChromeRow";
import { previewBridge } from "~/components/preview/previewBridge";
import { loadHostRemote } from "~/federation/host";
import { composeUiPlugins } from "~/federation/uiPlugins";
import {
  applyPreviewDesktopState,
  reconcilePreviewServerSessions,
  useThreadPreviewState,
} from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { ENVIRONMENT_ID, installFakeEnvironment } from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

const threadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("browser-toolbar-fixture"),
};
const address = "https://example.com/federated-browser";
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
  onStop,
  onFloat,
}: {
  visible: boolean;
  loading: boolean;
  stream: ServerBrowserHandle;
  onStop: () => void;
  onFloat: () => void;
}) {
  const state = useThreadPreviewState(threadRef);
  const session = state.sessions[desktop.tabId];
  const inputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef(stream);
  const streamed = session?.runtime === "server";
  return (
    <PreviewChromeRow
      url="https://example.com/"
      loading={loading}
      canGoBack
      canGoForward={false}
      refreshDisabled={false}
      urlInputRef={inputRef}
      onBack={() => {}}
      onForward={() => {}}
      onRefresh={() => {}}
      onStopLoading={onStop}
      onSubmit={() => {}}
      onPictureInPicture={onFloat}
      extensionActions={
        session ? (
          <BrowserExtensionSurface
            threadRef={threadRef}
            session={session}
            serverEpoch={state.serverEpoch}
            desktopOverlay={state.desktopByTabId[session.tabId] ?? null}
            renderer={streamed ? "streamed" : "native"}
            streamControl="agent"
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
        Component: () => <span>Other extension</span>,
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

it("runs emitted toolbar actions on the live preview route and revokes them when withdrawn", async () => {
  if (!previewBridge) throw new Error("The fixture needs a native preview bridge.");
  const native = {
    navigate: vi.mocked(previewBridge.navigate),
    refresh: vi.mocked(previewBridge.refresh),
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
    navigate: vi.fn((_url: string) => true),
    reload: vi.fn(() => true),
    withControl: vi.fn<ServerBrowserHandle["withControl"]>(async (signal, run) => {
      return !signal.aborted && run();
    }),
    history: () => {},
    stopLoading: () => {},
    viewport: () => {},
    canvas: () => null,
  } satisfies ServerBrowserHandle;
  const onStop = vi.fn();
  const onFloat = vi.fn();
  const view = (visible = true, loading = false) => (
    <AppAtomRegistryProvider>
      <Chrome
        visible={visible}
        loading={loading}
        stream={stream}
        onStop={onStop}
        onFloat={onFloat}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view());
  const open = screen.getByRole("button", { name: "Open test page" });
  const reload = screen.getByRole("button", { name: "Reload test page" });
  await expect.element(open).not.toBeInTheDocument();

  const fixture = await loadHostRemote<{ readRetainedController(): BrowserController | null }>({
    ...browserActionRelease.artifacts.web,
  });
  const retained = () => {
    const controller = fixture.readRetainedController();
    if (!controller) throw new Error("The emitted toolbar did not receive a controller.");
    return controller;
  };
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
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
  await open.click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sent");
  expect(native.navigate).toHaveBeenCalledExactlyOnceWith(runtimeTab, address);
  expect(stream.navigate).not.toHaveBeenCalled();
  await reload.click();
  expect(native.refresh).toHaveBeenCalledExactlyOnceWith(runtimeTab);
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
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sent");
  expect(stream.reload).toHaveBeenCalledTimes(1);

  stream.withControl.mockResolvedValueOnce(false);
  await open.click();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Couldn’t take control of this page");
  expect(stream.navigate).not.toHaveBeenCalled();
  expect(native.navigate).toHaveBeenCalledTimes(1);
  expect(native.refresh).toHaveBeenCalledTimes(1);

  const oldSurface = retained();
  await screen.rerender(view(false));
  await expect.element(reload).not.toBeInTheDocument();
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
  await expect.element(reload).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Stop", exact: true }).click();
  await screen.getByRole("button", { name: "Float preview over chat" }).click();
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(onFloat).toHaveBeenCalledTimes(1);
});
