import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import * as actualPackagesClientRuntimeSrcConnectionDriver from "../../../../packages/client-runtime/src/connection/driver.ts" with {
  rstest: "importActual",
};
import * as testFakeEnvironment from "../../test/fakeEnvironment" with { rstest: "importActual" };
import * as effectLayer from "effect/Layer" with { rstest: "importActual" };
import * as actualComponentsPreviewPreviewBridge from "~/components/preview/previewBridge" with {
  rstest: "importActual",
};
import * as actualPreviewStateStore from "~/previewStateStore" with { rstest: "importActual" };
import * as actualComponentsPreviewUsePreviewSession from "~/components/preview/usePreviewSession" with {
  rstest: "importActual",
};
import * as actualLibImageCompression from "~/lib/imageCompression" with { rstest: "importActual" };
import * as actualBrowserBrowserRecording from "~/browser/browserRecording" with {
  rstest: "importActual",
};

// A 1x1 PNG: screenshots go through image intake, which decodes them.
const PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

const desktop = rs.hoisted(() => {
  // Any bridge call the panel makes that this test does not care about resolves to a stub.
  const stub = (): unknown =>
    new Proxy(() => stub(), { get: (_target, key) => (key === "then" ? undefined : stub()) });
  const preview = {
    captureScreenshot: rs.fn(),
    readArtifact: rs.fn<(id: string, maxBytes: number) => Promise<Uint8Array>>(),
    revealArtifact: rs.fn(async () => undefined),
    recording: stub(),
  };
  const bridge = new Proxy(preview, {
    get: (target, key) => (key in target ? target[key as keyof typeof target] : stub()),
  });
  return {
    bridge,
    preview,
    recordingRuntimeTabId: null as string | null,
    stopBrowserRecording: rs.fn(),
    // While set, image compression waits on it, as a large screenshot would.
    compression: null as { started: boolean; gate: Promise<void> } | null,
  };
});

// The socket is the only fake layer of the app; the desktop preview host is stubbed above.
rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    actualPackagesClientRuntimeSrcConnectionDriver,
    testFakeEnvironment,
    effectLayer,
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Only the Electron preview host is stubbed; the rest of the app runs as on the web.
rs.mock(import("~/components/preview/previewBridge"), () => ({
  ...actualComponentsPreviewPreviewBridge,
  previewBridge: desktop.bridge as never,
}));
// The desktop host owns tab state; every thread here shows one loaded desktop tab.
rs.mock(import("~/previewStateStore"), () => {
  const actual = actualPreviewStateStore;
  return {
    ...actual,
    isPreviewSupportedInRuntime: () => true,
    useThreadPreviewState: ((ref: { threadId: string } | null | undefined) => {
      if (!ref) return actual.useThreadPreviewState(ref as never);
      return {
        ...actual.useThreadPreviewState(ref as never),
        activeTabId: "tab-1",
        desktopByTabId: {
          "tab-1": {
            hasWebContents: true,
            navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
            canGoBack: false,
            canGoForward: false,
            loading: false,
            zoomFactor: 1,
            pictureInPicture: false,
            colorScheme: "system",
            audioMuted: false,
            audible: false,
            controller: "none",
          },
        },
        sessions: {
          "tab-1": {
            threadId: ref.threadId,
            tabId: "tab-1",
            runtime: "desktop",
            navStatus: { _tag: "Success", url: "http://example.com/", title: "Example" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-07-13T00:00:00.000Z",
          },
        },
      };
    }) as never,
  };
});
rs.mock(import("~/components/preview/usePreviewSession"), () => ({
  ...actualComponentsPreviewUsePreviewSession,
  usePreviewSession: () => {},
}));
rs.mock(import("~/lib/imageCompression"), () => {
  const actual = actualLibImageCompression;
  return {
    ...actual,
    prepareImageForAttachment: async (
      ...args: Parameters<typeof actual.prepareImageForAttachment>
    ) => {
      const held = desktop.compression;
      if (held) {
        held.started = true;
        await held.gate;
      }
      return actual.prepareImageForAttachment(...args);
    },
  };
});
rs.mock(import("~/browser/browserRecording"), () => ({
  ...actualBrowserBrowserRecording,
  findActiveBrowserRecordingRuntimeTabId: () => desktop.recordingRuntimeTabId,
  stopBrowserRecording: desktop.stopBrowserRecording,
}));

// The vi.mock factories read this shared state, so each test starts from a clean copy.
function setup(recordingRuntimeTabId: string | null = null) {
  desktop.preview.captureScreenshot.mockReset();
  desktop.preview.readArtifact.mockReset();
  desktop.preview.revealArtifact.mockClear();
  desktop.stopBrowserRecording.mockReset();
  desktop.recordingRuntimeTabId = recordingRuntimeTabId;
  desktop.compression = null;
}

async function openThreadWithBrowser(threadIds: ReadonlyArray<string>) {
  // Wide enough for the docked right panel, as on a desktop window.
  await page.viewport(1600, 1000);
  await using stack = new AsyncDisposableStack();
  const threads = threadIds.map((id) => threadWithHistory(id, 1));
  stack.use(installFakeEnvironment(threads, { acceptCommands: true }));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByText(`Answer 0 for ${threadIds[0]}.`)).toBeVisible();
  useRightPanelStore
    .getState()
    .openBrowser(scopeThreadRef(ENVIRONMENT_ID, threads[0]!.id), "tab-1");
  // Unmounts the app, then the fake environment, as the tests' own bindings did.
  return { app: stack.move(), router, threads };
}

const draftOf = (threadId: string) =>
  useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, threadId as never));

const saved = (kind: "screenshot" | "recording") =>
  kind === "screenshot"
    ? {
        id: "shot",
        path: "/artifacts/shot.png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.length,
      }
    : { id: "clip", path: "/artifacts/clip.webm", mimeType: "video/webm", sizeBytes: 3 };

async function saveCapture(kind: "screenshot" | "recording") {
  const artifact = saved(kind);
  if (kind === "recording") {
    desktop.stopBrowserRecording.mockResolvedValue(artifact);
    desktop.preview.readArtifact.mockResolvedValue(new Uint8Array([1, 2, 3]));
    await page.getByRole("button", { name: "Stop recording" }).click();
  } else {
    desktop.preview.captureScreenshot.mockResolvedValue(artifact);
    desktop.preview.readArtifact.mockResolvedValue(PNG_BYTES);
    await page.getByRole("button", { name: "Capture screenshot" }).click();
  }
  await expect
    .element(page.getByText(kind === "screenshot" ? "Screenshot saved" : "Recording saved"))
    .toBeVisible();
  return artifact;
}

it.each(["screenshot", "recording"] as const)(
  "Attach to chat stages a saved %s in the open thread's composer",
  async (kind) => {
    setup(kind === "recording" ? "recording" : null);
    const { app, threads } = await openThreadWithBrowser([`thread-attach-${kind}`]);
    await using _app = app;
    const artifact = await saveCapture(kind);

    await page.getByRole("button", { name: "Attach to chat" }).click();

    await rs.waitFor(() => {
      const draft = draftOf(threads[0]!.id);
      const staged = kind === "screenshot" ? draft?.images : draft?.files;
      expect(staged?.map((attachment) => attachment.name)).toEqual([
        artifact.path.slice(artifact.path.lastIndexOf("/") + 1),
      ]);
    });
    expect(desktop.preview.readArtifact).toHaveBeenLastCalledWith(artifact.id, expect.any(Number));
    await expect.element(page.getByText("Unable to add to chat")).not.toBeAttached();
  },
);
