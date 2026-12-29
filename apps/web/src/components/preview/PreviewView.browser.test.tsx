import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
} from "@t3tools/contracts/browserProfile";
import {
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
} from "@t3tools/contracts/preview";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { type ComponentProps } from "react";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

import type { PreviewableServer } from "./useDiscoveredLocalServers";

const mocks = rs.hoisted(() => ({
  navigate: rs.fn(async (_tabId: string, _url: string): Promise<void> => undefined),
  rememberPreviewUrl: rs.fn(),
  readPreparedConnection: rs.fn(() => ({ httpBaseUrl: "http://172.25.85.75:3773" })),
  readEnvironmentScope: rs.fn((_environmentId?: unknown, _scope?: unknown) => true),
  setAnnotationSendEnabled: rs.fn(async (_tabId: string, _enabled: boolean): Promise<void> => {}),
  cancelPickElement: rs.fn(async (_tabId: string) => undefined),
  openPictureInPicture: rs.fn(async (_tabId: string): Promise<void> => undefined),
  closePictureInPicture: rs.fn(async (_tabId: string): Promise<void> => undefined),
  pickElement: rs.fn(),
  addPreviewAnnotation: rs.fn(),
  addImage: rs.fn(),
  pictureInPicture: false,
  showEmptyState: false,
  idleServerTab: false,
  idleDesktopTab: false,
  idleDesktopOverlay: false,
  loading: false,
  unreachableDesktopOverlay: false,
  nativeServerTab: false,
  streamedServerTab: false,
  serverEpoch: null as string | null,
  servers: [] as PreviewableServer[],
  recordingTabIds: new Set<string>(),
  recordingRuntimeTabId: null as string | null,
  recordVisitForThread: rs.fn(),
  captureScreenshot: rs.fn(),
  stopBrowserRecording: rs.fn(),
  readArtifact: rs.fn(async (_path: string) => new Uint8Array([1, 2, 3])),
}));

const STUB_BROWSER_DEFAULTS = {
  viewport: FILL_PREVIEW_VIEWPORT,
  zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR,
  appearance: DEFAULT_PREVIEW_APPEARANCE,
  autoShowFloatingPreview: true,
  profiles: BUILT_IN_BROWSER_PROFILES,
  profileId: DEFAULT_BROWSER_PROFILE_ID,
};

// The desktop bridge only exists inside Electron; the view reads it once at import.
rs.mock(import("./previewBridge"), () => ({
  ...rs.requireActual<typeof import("./previewBridge")>("./previewBridge"),
  previewBridge: {
    navigate: mocks.navigate,
    pickElement: mocks.pickElement,
    captureScreenshot: mocks.captureScreenshot,
    readArtifact: mocks.readArtifact,
    revealArtifact: rs.fn(async () => undefined),
    annotationVoice: { onEvent: () => () => {}, update: async () => {} },
    setAnnotationSendEnabled: mocks.setAnnotationSendEnabled,
    cancelPickElement: mocks.cancelPickElement,
    refresh: rs.fn(async () => undefined),
    goBack: rs.fn(async () => undefined),
    goForward: rs.fn(async () => undefined),
    hardReload: rs.fn(async () => undefined),
    openDevTools: rs.fn(async () => undefined),
    setColorScheme: rs.fn(async () => undefined),
    zoomIn: rs.fn(async () => undefined),
    zoomOut: rs.fn(async () => undefined),
    resetZoom: rs.fn(async () => undefined),
    clearCookies: rs.fn(async () => undefined),
    clearCache: rs.fn(async () => undefined),
    pictureInPicture: {
      open: mocks.openPictureInPicture,
      close: mocks.closePictureInPicture,
    },
    findInPage: rs.fn(async () => undefined),
    stopFindInPage: rs.fn(async () => undefined),
    onFindResult: rs.fn(() => () => undefined),
  } as never,
}));
rs.mock(import("~/browserHistoryStore"), () => ({
  ...rs.requireActual<typeof import("~/browserHistoryStore")>("~/browserHistoryStore"),
  recordVisitForThread: mocks.recordVisitForThread,
}));
rs.mock(import("~/state/session"), () => ({
  ...rs.requireActual<typeof import("~/state/session")>("~/state/session"),
  readPreparedConnection: mocks.readPreparedConnection as never,
  readEnvironmentScope: mocks.readEnvironmentScope,
  useEnvironmentScope: mocks.readEnvironmentScope,
}));
rs.mock(import("~/browser/browserDefaults"), () => ({
  ...rs.requireActual<typeof import("~/browser/browserDefaults")>("~/browser/browserDefaults"),
  useBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
  getBrowserDefaults: () => STUB_BROWSER_DEFAULTS,
}));
rs.mock(import("~/previewStateStore"), () => ({
  ...rs.requireActual<typeof import("~/previewStateStore")>("~/previewStateStore"),
  rememberPreviewUrl: mocks.rememberPreviewUrl,
  useThreadPreviewState: (() => ({
    activeTabId: "tab-1",
    serverEpoch: mocks.serverEpoch,
    desktopByTabId: {
      "tab-1": {
        hasWebContents: true,
        navStatus: mocks.idleDesktopOverlay
          ? { _tag: "Idle" }
          : mocks.unreachableDesktopOverlay
            ? {
                _tag: "LoadFailed",
                url: "http://example.com/",
                title: "",
                code: -2,
                description: "ERR_FAILED",
              }
            : { _tag: "Success", url: "http://example.com/", title: "Example" },
        canGoBack: false,
        canGoForward: false,
        loading: mocks.loading,
        zoomFactor: 1,
        pictureInPicture: mocks.pictureInPicture,
        colorScheme: "system",
        audioMuted: false,
        audible: false,
        controller: "none",
      },
    },
    recentlySeenUrls: [],
    sessions: mocks.showEmptyState
      ? {}
      : mocks.idleServerTab || mocks.idleDesktopTab
        ? {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.idleDesktopTab ? "desktop" : "server",
              navStatus: { _tag: "Idle" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          }
        : {
            "tab-1": {
              threadId: "thread-1",
              tabId: "tab-1",
              runtime: mocks.nativeServerTab || mocks.streamedServerTab ? "server" : "desktop",
              navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
              canGoBack: false,
              canGoForward: false,
              updatedAt: "2026-07-13T00:00:00.000Z",
            },
          },
  })) as never,
}));
rs.mock(import("~/connection/catalog"), () => {
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const actual = rs.requireActual<typeof import("~/connection/catalog")>("~/connection/catalog");
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[EnvironmentId.make("environment-1"), { target: { label: "WSL" } }]]),
  });
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogValueAtom as never,
    },
  };
});
rs.mock(import("~/state/environments"), () => ({
  ...rs.requireActual<typeof import("~/state/environments")>("~/state/environments"),
  useEnvironmentHttpBaseUrl: () => "http://172.25.85.75:3773",
  usePrimaryEnvironmentId: () => null,
}));
rs.mock(import("~/browser/browserRecording"), () => ({
  ...rs.requireActual<typeof import("~/browser/browserRecording")>("~/browser/browserRecording"),
  findActiveBrowserRecordingRuntimeTabId: () => mocks.recordingRuntimeTabId,
  useActiveBrowserRecordingTabIds: () => mocks.recordingTabIds,
  stopBrowserRecording: mocks.stopBrowserRecording,
}));
rs.mock(import("./useDiscoveredLocalServers"), () => ({
  ...rs.requireActual<typeof import("./useDiscoveredLocalServers")>("./useDiscoveredLocalServers"),
  useDiscoveredLocalServers: () => mocks.servers,
}));
rs.mock(import("./usePreviewSession"), () => ({
  ...rs.requireActual<typeof import("./usePreviewSession")>("./usePreviewSession"),
  usePreviewSession: () => {},
}));

// Capture toasts belong to the capture's thread and only render while it is open.
rs.mock(import("~/hooks/useThreadRouteTarget"), () => ({
  ...rs.requireActual<typeof import("~/hooks/useThreadRouteTarget")>(
    "~/hooks/useThreadRouteTarget",
  ),
  useThreadRouteTarget: () => ({
    kind: "server" as const,
    threadRef: { environmentId: "environment-1", threadId: "thread-1" } as never,
  }),
}));

rs.mock(import("~/browser/previewRuntime"), () => ({
  ...rs.requireActual<typeof import("~/browser/previewRuntime")>("~/browser/previewRuntime"),
  useRendersServerTabNatively: () => mocks.nativeServerTab,
}));

rs.mock(import("~/browser/browserViewportActions"), { spy: true });
// The real surface opens a preview stream to the server; only its box matters here.
rs.mock(import("~/browser/ServerBrowserSurface"), () => ({
  ...rs.requireActual<typeof import("~/browser/ServerBrowserSurface")>(
    "~/browser/ServerBrowserSurface",
  ),
  ServerBrowserSurface: ((props: { className?: string }) => (
    <div data-testid="server-browser-surface" className={props.className} />
  )) as never,
}));

import { installUiComposition } from "~/federation/uiComposition";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { PreviewView } from "./PreviewView";
import { ToastProvider } from "~/components/ui/toast";
import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "../chat/ChatComposer";

import { pressKeys } from "../../../test/browserActions";

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const TEST_RUNTIME_TAB_ID = previewRuntimeTabId(TEST_THREAD_REF, null, "tab-1");

function view(onSendAnnotation?: ComponentProps<typeof PreviewView>["onSendAnnotation"]) {
  return (
    <PreviewView
      threadRef={TEST_THREAD_REF}
      tabId="tab-1"
      visible
      {...(onSendAnnotation ? { onSendAnnotation } : {})}
    />
  );
}

// The mocked modules and stores are shared by the whole file, so every test starts by
// resetting them.
function setup() {
  rs.clearAllMocks();
  mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
  mocks.setAnnotationSendEnabled.mockReset().mockResolvedValue(undefined);
  mocks.pickElement.mockReset();
  mocks.pictureInPicture = false;
  mocks.showEmptyState = false;
  mocks.idleServerTab = false;
  mocks.idleDesktopTab = false;
  mocks.idleDesktopOverlay = false;
  mocks.loading = false;
  mocks.unreachableDesktopOverlay = false;
  mocks.nativeServerTab = false;
  mocks.streamedServerTab = false;
  mocks.serverEpoch = null;
  mocks.servers = [];
  mocks.recordingTabIds = new Set();
  mocks.recordingRuntimeTabId = null;
  useComposerDraftStore.setState({
    addPreviewAnnotation: mocks.addPreviewAnnotation,
    addImage: mocks.addImage,
  });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useBrowserPointerStore.setState({ byTabId: {} });
}

describe("PreviewView", () => {
  it("refuses the submitted address and the resolved discovery URL before navigating", async () => {
    setup();
    mocks.idleDesktopTab = true;
    mocks.idleDesktopOverlay = true;
    mocks.servers = [
      {
        host: "localhost",
        port: 4443,
        url: "https://172.25.85.75:4443/site",
        requestedUrl: "https://localhost:4443/site",
        processName: "Fixture server",
        source: "scanner",
        pid: 1,
        terminal: null,
      },
    ];
    const release = {
      format: 1,
      pluginId: "test/preview-policy",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: [
        {
          localId: "deny",
          kind: "browser.navigation.deny",
          order: 0,
          origins: ["https://blocked.example", "https://172.25.85.75:4443"],
        },
      ],
      artifacts: { web: { entry: "/mf-manifest.json", expose: "./ui" } },
    } as const;
    const install = (enabled: boolean) =>
      installUiComposition(
        createComposerUiRegistry({ format: 1, plugins: [{ enabled, release }] }),
      );
    using _selected = { [Symbol.dispose]: install(true) };
    await using screen = await render(
      <ToastProvider position="bottom-right" timeout={0}>
        {view()}
      </ToastProvider>,
    );
    const address = screen.getByRole("textbox", { name: "Search or enter URL" });
    await address.fill("https://BLOCKED.example:443/page");
    await pressKeys("{Enter}");
    expect(mocks.navigate).not.toHaveBeenCalled();
    const blocked = page.getByText("A browser extension blocked this address", { exact: true });
    await expect.element(blocked).toBeVisible();

    await page.getByRole("button", { name: /Fixture server/ }).click();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.rememberPreviewUrl).not.toHaveBeenCalled();
    expect(mocks.recordVisitForThread).not.toHaveBeenCalled();

    using _disabled = { [Symbol.dispose]: await act(() => install(false)) };
    await page.getByRole("button", { name: /Fixture server/ }).click();
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      TEST_RUNTIME_TAB_ID,
      "https://172.25.85.75:4443/site",
    );
    expect(mocks.recordVisitForThread).toHaveBeenCalledExactlyOnceWith(
      TEST_THREAD_REF,
      "https://localhost:4443/site",
    );
  });

  const savedCapture = (kind: "screenshot" | "recording", sizeBytes = 3) => {
    const artifact =
      kind === "screenshot"
        ? { id: "shot", path: "/artifacts/shot.png", mimeType: "image/png", sizeBytes }
        : { id: "clip", path: "/artifacts/clip.webm", mimeType: "video/webm", sizeBytes };
    if (kind === "recording") {
      mocks.recordingRuntimeTabId = TEST_RUNTIME_TAB_ID;
      mocks.stopBrowserRecording.mockResolvedValue(artifact);
    } else {
      mocks.captureScreenshot.mockResolvedValue(artifact);
    }
    return artifact;
  };

  const renderWithComposer = (handle: Partial<ChatComposerHandle>) =>
    render(
      <ComposerHandleContext value={{ current: handle as ChatComposerHandle }}>
        <ToastProvider timeout={0}>{view()}</ToastProvider>
      </ComposerHandleContext>,
    );

  it.each([
    { kind: "screenshot", capture: "Capture screenshot", saved: "Screenshot saved" },
  ] as const)("stages a saved $kind in its chat from Attach to chat", async (capture) => {
    setup();
    const artifact = savedCapture(capture.kind);
    const attachFilesToThread = rs.fn(async (_threadRef: unknown, _files: File[]) => true);
    const attachmentLimitFor = rs.fn(() => ({ maxBytes: 1024, indirectRoute: null }));
    await using _screen = await renderWithComposer({ attachFilesToThread, attachmentLimitFor });
    await page.getByRole("button", { name: capture.capture }).click();
    await expect.element(page.getByText(capture.saved)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy image" })).not.toBeAttached();
    await page.getByRole("button", { name: "Attach to chat" }).click();

    await rs.waitFor(() => expect(attachFilesToThread).toHaveBeenCalledOnce());
    expect(attachmentLimitFor).toHaveBeenCalledWith(TEST_THREAD_REF, {
      name: artifact.path.slice(11),
      type: artifact.mimeType,
    });
    expect(mocks.readArtifact).toHaveBeenCalledWith(artifact.id, 1024);
    const [threadRef, [file]] = attachFilesToThread.mock.calls[0]!;
    expect(threadRef).toBe(TEST_THREAD_REF);
    expect(file).toMatchObject({ name: artifact.path.slice(11), type: artifact.mimeType, size: 3 });

    attachmentLimitFor.mockReturnValue(null as never);
    await page.getByRole("button", { name: "Attach to chat" }).click();
    await expect
      .element(page.getByText("Open the chat this capture came from and try again."))
      .toBeVisible();
    expect(mocks.readArtifact).toHaveBeenCalledOnce();
  });

  it("disables Float preview over chat on an idle server tab until a page loads", async () => {
    setup();
    mocks.idleServerTab = true;
    await using screen = await render(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeDisabled();

    mocks.idleServerTab = false;
    mocks.streamedServerTab = true;
    await screen.rerender(view());
    await expect
      .element(page.getByRole("button", { name: "Float preview over chat" }))
      .toBeEnabled();
  });

  it("keeps Stop recording enabled when the recorded page fails", async () => {
    setup();
    mocks.unreachableDesktopOverlay = true;
    mocks.recordingRuntimeTabId = TEST_RUNTIME_TAB_ID;
    mocks.recordingTabIds = new Set([TEST_RUNTIME_TAB_ID]);
    await using _screen = await render(view());

    await expect.element(page.getByRole("button", { name: "Stop recording" })).toBeEnabled();
  });
});
