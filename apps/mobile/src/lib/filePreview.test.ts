import { act, createElement, Fragment, useEffect, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Pressable } from "react-native";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { inlineFilePreviewKind, isPdfFile } from "./filePreview";
import { ThreadInlineFilePreview } from "../features/threads/ThreadInlineFilePreview";
import {
  ThreadMediaRetainContext,
  ThreadMediaVisibleContext,
} from "../features/threads/ThreadMarkdownVideo";
import { AudioFilePreview } from "../features/files/AudioFilePreview";
import { MediaVideoPlayer } from "../components/MediaVideoPlayer";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { acquireAudioSession, activateAudioSession, releaseAudioSession } from "./audioSession";
import { ThreadFeed } from "../features/threads/ThreadFeed";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { MarkdownImageRenderer } from "../native/SelectableMarkdownText";
import type { FilePreviewItem, FilePreviewSource } from "../components/ui/FilePreviewModal.types";
import * as react2 from "react" with { rstest: "importActual" };
import * as actualFeaturesThreadsThreadMarkdownVideo from "../features/threads/ThreadMarkdownVideo" with {
  rstest: "importActual",
};
import * as actualT3toolsClientRuntimeStateRuntime from "@t3tools/client-runtime/state/runtime" with {
  rstest: "importActual",
};
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };

const audio = rs.hoisted(() => ({
  status: {
    playing: false,
    isLoaded: false,
    error: null,
    didJustFinish: false,
    currentTime: 0,
    duration: 10,
    isBuffering: false,
  },
  player: {
    play: rs.fn(),
    pause: rs.fn((_deactivateSession?: boolean) => {}),
    release: rs.fn(),
    replace: rs.fn(),
    seekTo: rs.fn(async () => {}),
  },
  refresh: rs.fn<() => Promise<string | null>>(),
  setAudioMode: rs.fn(async (_mode: unknown) => {}),
  setActive: rs.fn(async (_active: boolean) => {}),
  setSessionOwner: rs.fn((_owned: boolean) => {}),
  sessionOwned: false,
  enabled: true,
  played: rs.fn(),
  video: {
    playing: false,
    playbackRequested: false,
    status: "readyToPlay",
    play: rs.fn(),
    pause: rs.fn(),
    replaceAsync: rs.fn(async (_source: unknown) => {}),
    addListener: rs.fn(),
  },
  videoListeners: new Set<(event: { isPlaying: boolean }) => void>(),
  videoStatusListeners: new Set<(event: { status: string }) => void>(),
  videoEndListeners: new Set<() => void>(),
  videoRequestListeners: new Set<(event: { isPlaybackRequested: boolean }) => void>(),
  navigate: rs.fn(),
  query: rs.fn(),
}));
rs.mock("../features/read-aloud/ReadAloudButton", () => ({
  ReadAloudButton: () => null,
  useReadAloudHighlight: () => null,
}));
rs.mock("../features/read-aloud/useReadAloudSettings", () => ({
  useReadAloudSettings: () => ({ provider: "off" }),
}));
rs.mock("../features/read-aloud/playback", () => ({
  readAloudController: {
    getSnapshot: () => ({ id: null }),
    subscribe: () => () => {},
    isReading: () => false,
    stop: rs.fn(),
    stopMatching: rs.fn(),
  },
}));
rs.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: audio.setSessionOwner },
  useAudioPlayer: () => audio.player,
  createAudioPlayer: () => audio.player,
  useAudioPlayerStatus: () => audio.status,
  setAudioModeAsync: audio.setAudioMode,
  setIsAudioActiveAsync: audio.setActive,
}));
rs.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ({ isReady: () => false }),
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: audio.navigate }),
  useRoute: () => ({ name: "Thread", params: {} }),
  useFocusEffect: (callback: () => (() => void) | undefined) => useEffect(callback, [callback]),
}));
rs.mock("react-native", () => ({
  Platform: { OS: "android", select: (values: { android?: unknown }) => values.android },
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    addEventListener: () => ({ remove() {} }),
  },
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Pressable: (props: {
    children?: ReactNode;
    onPress: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { busy: boolean };
  }) =>
    createElement(
      "button",
      {
        onClick: props.onPress,
        disabled: props.disabled,
        "aria-label": props.accessibilityLabel,
        "aria-busy": props.accessibilityState?.busy,
      },
      props.children,
    ),
}));
rs.mock("../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
rs.mock("../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
rs.mock("../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../components/ui/Button", () => ({
  Button: (props: { label: string; onPress(): void; disabled?: boolean }) =>
    createElement("button", { onClick: props.onPress, disabled: props.disabled }, props.label),
}));
rs.mock("expo", () => ({
  requireNativeModule: () => ({ is24HourFormat: () => true }),
  useEvent: (_player: unknown, _event: unknown, initial: unknown) => initial,
  useReleasingSharedObjectWithLifecycle: (
    lifecycle: {
      factory: () => typeof audio.player;
      release: (player: typeof audio.player) => void;
    },
    dependencies: ReadonlyArray<unknown>,
  ) => {
    const player = useMemo(lifecycle.factory, dependencies);
    useEffect(() => () => lifecycle.release(player), [player]);
    return player;
  },
}));
rs.mock("expo-video", () => ({
  useVideoPlayer: () => audio.video,
  VideoView: () => null,
}));
rs.mock("../components/VideoThumbnailImage", () => ({ VideoThumbnailImage: () => null }));
rs.mock("../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("../components/MediaActionsMenu", () => ({
  MediaActionsMenu: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../state/mediaActions", () => ({
  useMediaActions: () => ({ sharing: false, actions: [] }),
}));
rs.mock("./videoAudioSession", () => ({
  useMediaAudioSessionHold() {},
  useFullscreenVideoOpen: () => false,
}));
rs.mock("../state/assets", () => ({
  useNewSession() {},
  useRefreshAssetUrl: () => audio.refresh,
  useRefreshAssetUrlSuccess: () => async () => {
    const url = await audio.refresh();
    return url === null ? null : { url };
  },
  useAssetUrlState: () => ({ _tag: "Success", url: "https://example.com/clip.mp4" }),
  useImageAssetUrlState: () => ({ _tag: "Success", url: "https://example.com/clip.mp4" }),
  assetEnvironment: {},
}));
rs.mock("../features/threads/ThreadMarkdownVideo", () => {
  const { createContext } = react2;
  const actual = actualFeaturesThreadsThreadMarkdownVideo;
  return {
    ...actual,
    ThreadMediaVisibleContext: createContext(true),
    ThreadMarkdownVideo: (props: Parameters<typeof actual.ThreadMarkdownVideo>[0]) =>
      createElement(actual.ThreadMarkdownVideo, { ...props, thumbnailVisible: true }),
  };
});

rs.mock("@t3tools/client-runtime/state/runtime", () => ({
  ...actualT3toolsClientRuntimeStateRuntime,
  executeAtomQuery: (...args: unknown[]) => audio.query(...args),
}));
rs.mock("../state/projects", () => ({
  projectEnvironment: {
    searchEntries: (input: unknown) => input,
    fileMetadata: (input: unknown) => input,
  },
}));
rs.mock("../state/server", () => {
  const { Atom } = effectReactivity;
  const noConfig = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => noConfig } };
});
rs.mock("../state/session", () => ({
  readEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://example.com" } }),
}));
rs.mock("../state/atom-registry", () => ({ appAtomRegistry: {} }));
rs.mock("../state/threads", () => {
  const { Atom } = effectReactivity;
  // The feed scopes a message's plugin rows by its thread's project; these threads have none.
  const noShell = Atom.make(null);
  return { environmentThreadShells: { threadShellAtom: () => noShell }, threadEnvironment: {} };
});
rs.mock("../features/threads/useThreadChipIcons", () => ({ useThreadChipIcons: () => new Map() }));
rs.mock("../features/threads/useLiveThreadLinkLabels", () => ({
  useLiveThreadLinkLabels: (text: string) => text,
}));
rs.mock("../state/entities", () => ({
  useEnvironmentPreviewTunnelOff: () => false,
}));
rs.mock("../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
rs.mock("../features/threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => rs.fn() }));
rs.mock("../features/threads/HandoffRequestCard", () => ({ HandoffRequestCard: () => null }));
rs.mock("../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: null }),
}));
rs.mock("../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
}));
rs.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => rs.fn() }));
rs.mock("../state/use-atom-command", () => ({}));
rs.mock("../state/v2-item-support", () => ({}));
rs.mock("../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: (props: {
    markdown: string;
    onLinkPress(href: string): void;
    renderImage?: MarkdownImageRenderer;
  }) => {
    const embeds = [...props.markdown.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
    return createElement(
      "div",
      null,
      createElement("button", { onClick: () => props.onLinkPress("target.ts") }, props.markdown),
      embeds.map(([, alt, href], index) =>
        createElement(
          Fragment,
          // oxlint-disable-next-line react/no-array-index-key -- the mock's embeds never reorder
          { key: index },
          props.renderImage?.({ href: href!, alt: alt!, title: null }),
        ),
      ),
    );
  },
}));
rs.mock("@legendapp/list/keyboard", () => ({
  KeyboardAwareLegendList: (props: {
    data: ThreadFeedEntry[];
    renderItem(info: { item: ThreadFeedEntry; index: number }): ReactNode;
  }) =>
    props.data.map((item, index) =>
      createElement("div", { key: item.id }, props.renderItem({ item, index })),
    ),
}));
rs.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: rs.fn() },
}));
rs.mock("react-native-nitro-modules", () => ({
  NitroModules: { hasHybridObject: () => false },
}));
rs.mock("@legendapp/list/react-native", () => ({
  useViewabilityAmount: (callback: (token: { sizeVisible: number }) => void) =>
    useEffect(() => callback({ sizeVisible: 1 }), [callback]),
}));
rs.mock("react-native-reanimated", () => {
  const transition = { delay: () => transition, duration: () => transition };
  return {
    default: { View: ({ children }: { children?: ReactNode }) => children },
    FadeIn: transition,
    FadeInDown: transition,
    FadeInUp: transition,
  };
});
rs.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
rs.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
rs.mock("expo-image", () => ({ Image: () => null }));
rs.mock("expo/fetch", () => ({}));
rs.mock("react-native-svg", () => ({}));
rs.mock("uniwind", () => ({}));
rs.mock("../components/ui/Dialog", () => ({}));
rs.mock("../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress(): void }) =>
    createElement("button", { onClick: onPress }, label),
}));
rs.mock("../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => children,
}));
function previewPath(item: FilePreviewItem) {
  return "resource" in item && "path" in item.resource ? item.resource.path : null;
}

rs.mock("../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: ({ source }: { source: FilePreviewSource | null }) =>
    source
      ? createElement("div", {
          "data-file-preview": source.name,
          "data-selected-path": previewPath(source),
          "data-gallery": JSON.stringify(source.gallery?.map(previewPath)),
        })
      : null,
}));
rs.mock("../components/ui/Toast", () => ({ Toast: () => null }));
rs.mock("../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
rs.mock("../components/ComposerContextSheet", () => ({}));
rs.mock("../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => rs.fn() }));
rs.mock("../features/threads/LinkRequestCard", () => ({ LinkRequestCard: () => null }));
rs.mock("../native/useMarkdownImageSource", () => ({ useMarkdownImageSource: () => rs.fn() }));
rs.mock("../native/useEnrichedLinkVariants", () => ({
  enrichedThreadLinkCustomization: () => undefined,
  enrichedContextLinkCustomization: () => undefined,
  withChipIcon: (value: unknown) => value,
}));
rs.mock("../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
rs.mock("../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
rs.mock("../features/layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => null,
}));
rs.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 14 },
    themeAppearance: "dark",
    fontFamilies: { regular: "System", medium: "System", bold: "System" },
    monoFontFamily: "ui-monospace",
  }),
}));
rs.mock("./useUniwindTheme", () => ({
  useUniwindTheme: () => new Proxy({}, { get: () => "#000000" }),
}));
rs.mock("./composerContextClipboard", () => ({}));
rs.mock("./copyTextWithHaptic", () => ({}));
rs.mock("./openExternalUrl", () => ({}));
rs.mock("./attachmentDownload", () => ({}));
rs.mock("./uuid", () => ({}));
rs.mock("../features/threads/thread-context-divider", () => ({}));
rs.mock("../features/threads/thread-handoff-row", () => ({ ThreadModelSwitchNote: () => null }));
rs.mock("../features/threads/ThreadGuestShareBar", () => ({ useThreadGuestShare: () => null }));
rs.mock("../features/threads/SecretRequestCard", () => ({}));
rs.mock("../features/threads/LinkRequestCard", () => ({ LinkRequestCard: () => null }));
rs.mock("../features/threads/worktree-setup-card", () => ({}));
rs.mock("../features/threads/CopyTextButton", () => ({ CopyTextButton: () => null }));
rs.mock("../features/threads/thread-work-log", () => ({ THREAD_DISCLOSURE_TRANSITION_MS: 100 }));
rs.mock("../features/threads/thread-subagent-group", () => ({ ThreadSubagentGroup: () => null }));
rs.mock("../features/threads/CollapsibleUserMessageBody", () => ({
  CollapsibleUserMessageBody: (props: { children: ReactNode }) => props.children,
}));
rs.mock("../features/threads/HtmlRenderWebView", () => ({}));
rs.mock("../features/threads/McpAppWebView", () => ({}));
rs.mock("../features/layout/AdaptiveWorkspaceLayout", () => ({
  useWorkspacePaneState: () => ({ fileInspector: { supported: false } }),
}));
rs.mock("../features/threads/thread-workflow-opening", () => ({ useWorkflowOpening: () => null }));
rs.mock("../features/threads/useFileChipShare", () => ({ useFileChipShare: () => rs.fn() }));
rs.mock("../features/threads/ZoomableImagePressable", () => ({
  ZoomableImagePressable: Pressable,
}));
rs.mock("../features/review/ReviewCommentCard", () => ({ useReviewCommentColors: () => ({}) }));
rs.mock("../features/prompt-links/prompt-link-actions", () => ({}));
rs.mock("@react-navigation/elements", () => {
  const { createContext } = react2;
  return { HeaderHeightContext: createContext(0) };
});

describe("ThreadInlineFilePreview playback", () => {
  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(() => {
    audio.sessionOwned = false;
    audio.setSessionOwner.mockImplementation((owned) => {
      audio.sessionOwned = owned;
    });
    audio.player.pause.mockReset();
    audio.enabled = true;
    audio.setActive.mockImplementation(async (enabled) => {
      audio.enabled = enabled;
    });
    // Expo's play() silently does nothing while its global gate is disabled.
    audio.player.play.mockImplementation(() => {
      if (audio.enabled) audio.played();
    });
    audio.video.addListener.mockImplementation(
      (event: string, listener: (event: { isPlaying: boolean }) => void) => {
        if (event === "playbackRequestedChange") {
          const requestListener = listener as unknown as (event: {
            isPlaybackRequested: boolean;
          }) => void;
          audio.videoRequestListeners.add(requestListener);
          return { remove: () => audio.videoRequestListeners.delete(requestListener) };
        }
        if (event === "statusChange") {
          const statusListener = listener as unknown as (event: { status: string }) => void;
          audio.videoStatusListeners.add(statusListener);
          return { remove: () => audio.videoStatusListeners.delete(statusListener) };
        }
        if (event === "playToEnd") {
          const endListener = listener as unknown as () => void;
          audio.videoEndListeners.add(endListener);
          return { remove: () => audio.videoEndListeners.delete(endListener) };
        }
        audio.videoListeners.add(listener);
        return { remove: () => audio.videoListeners.delete(listener) };
      },
    );
    audio.video.play.mockImplementation(() => {
      audio.video.playing = true;
      audio.video.playbackRequested = true;
      for (const listener of audio.videoRequestListeners) listener({ isPlaybackRequested: true });
      for (const listener of audio.videoListeners) listener({ isPlaying: audio.video.playing });
    });
    audio.video.pause.mockImplementation(() => {
      const wasRequested = audio.video.playbackRequested;
      const wasPlaying = audio.video.playing;
      audio.video.playbackRequested = false;
      audio.video.playing = false;
      if (wasRequested) {
        for (const listener of audio.videoRequestListeners)
          listener({ isPlaybackRequested: false });
      }
      if (wasPlaying) {
        for (const listener of audio.videoListeners) listener({ isPlaying: false });
      }
    });
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    rs.clearAllMocks();
    audio.refresh.mockReset();
    audio.setAudioMode.mockReset();
    audio.setActive.mockReset();
    audio.video.status = "readyToPlay";
    audio.status = {
      playing: false,
      isLoaded: false,
      error: null,
      didJustFinish: false,
      currentTime: 0,
      duration: 10,
      isBuffering: false,
    };
  });

  it("plays inline, opens the file viewer, and yields viewer playback to recording", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    audio.status = { ...audio.status, isLoaded: true };
    const container = document.createElement("div");
    root = createRoot(container);
    const openViewer = () =>
      root!.render(
        createElement(AudioFilePreview, {
          uri: "https://example.com/sound.mp3",
          environmentId: null,
          onRetry() {},
        }),
      );
    await act(async () =>
      root!.render(
        createElement(ThreadInlineFilePreview, {
          source: { kind: "document", name: "sound.mp3", uri: "https://example.com/sound.mp3" },
          onOpen: openViewer,
        }),
      ),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Play audio"]')!.click(),
    );
    expect(audio.played).toHaveBeenCalledOnce();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Open sound.mp3"]')!.click(),
    );
    expect(audio.enabled).toBe(true);
    const play = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Play",
    )!;
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(2);
    audio.player.pause.mockClear();
    let recording!: ReturnType<typeof acquireAudioSession>;
    await act(async () => {
      recording = acquireAudioSession("recording");
    });
    expect(audio.player.pause).toHaveBeenCalledOnce();
    await activateAudioSession(recording);
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(2);
    await releaseAudioSession(recording);
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(3);
    expect(audio.enabled).toBe(true);
  });

  it("keeps thread video playback and native controls working after audio releases", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const recording = acquireAudioSession("recording");
    await activateAudioSession(recording);
    await releaseAudioSession(recording);
    const modes = audio.setAudioMode.mock.calls.length;
    const activations = audio.setActive.mock.calls.length;
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () =>
      root!.render(
        createElement(MediaVideoPlayer, {
          uri: "https://example.com/clip.mp4",
          name: "clip.mp4",
          thumbnailKey: "clip",
          expanded: true,
          autoPlay: true,
        }),
      ),
    );
    expect(audio.video.playing).toBe(true);
    expect(audio.setAudioMode).toHaveBeenCalledTimes(modes);
    expect(audio.setActive).toHaveBeenCalledTimes(activations);
    audio.video.pause();
    audio.video.play();
    expect(audio.video.playing).toBe(true);
    const takeover = acquireAudioSession("recording");
    expect(audio.video.playing).toBe(false);
    await activateAudioSession(takeover);
    audio.video.play();
    expect(audio.video.playing).toBe(false);
    await releaseAudioSession(takeover);
    audio.video.play();
    expect(audio.video.playing).toBe(true);
    await act(async () => root!.unmount());
    root = undefined;
    expect(audio.video.playing).toBe(false);
  });

  it("keeps a started inline audio player mounted when its row scrolls out of view", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    audio.status = { ...audio.status, isLoaded: true };
    const container = document.createElement("div");
    root = createRoot(container);
    const retainRow = rs.fn();
    const render = (visible: boolean) =>
      root!.render(
        createElement(
          ThreadMediaRetainContext,
          { value: retainRow },
          createElement(
            ThreadMediaVisibleContext,
            { value: visible },
            createElement(ThreadInlineFilePreview, {
              source: { kind: "document", name: "sound.mp3", uri: "https://example.com/sound.mp3" },
              onOpen() {},
            }),
          ),
        ),
      );
    await act(async () => render(true));
    const playButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Play audio"]');
    const pauseButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Pause audio"]');
    expect(playButton()).not.toBeNull();
    // An idle preview still unmounts off-screen, so off-screen rows stay cheap.
    await act(async () => render(false));
    expect(playButton()).toBeNull();
    await act(async () => render(true));
    await act(async () => playButton()!.click());
    expect(audio.player.play).toHaveBeenCalledOnce();
    expect(pauseButton()).not.toBeNull();
    // The feed list recycles rows beyond its draw distance, so the row itself is pinned too.
    expect(retainRow).toHaveBeenLastCalledWith(true);
    audio.player.release.mockClear();
    audio.player.pause.mockClear();
    // Scrolling the playing chip out of view (or a new reply pushing it out)
    // must not unmount it: unmounting disposes the native player mid-playback.
    await act(async () => render(false));
    expect(pauseButton()).not.toBeNull();
    expect(audio.player.release).not.toHaveBeenCalled();
    expect(audio.player.pause).not.toHaveBeenCalled();
    // Once playback finishes, the off-screen preview can unmount again.
    audio.status = { ...audio.status, didJustFinish: true, currentTime: 10 };
    await act(async () => render(false));
    expect(pauseButton()).toBeNull();
    expect(playButton()).toBeNull();
    expect(audio.player.release).toHaveBeenCalledOnce();
    expect(retainRow).toHaveBeenLastCalledWith(false);
  });
});

describe("PDF preview detection", () => {
  it.each([
    [{ name: "download", mimeType: "APPLICATION/PDF; charset=binary" }, true],
    [{ name: "https://example.com/report.pdf?signature=abc#page=2" }, true],
  ])("classifies %j as %s", (file, expected) => {
    expect(isPdfFile(file)).toBe(expected);
  });
});

describe("inline file previews", () => {
  it.each([
    [{ name: "sound.MP3" }, "audio"],
    [{ name: "sound", mimeType: "audio/wav" }, "audio"],
    [{ name: "file.zip" }, null],
  ])("classifies %j as %s", (file, expected) => {
    expect(inlineFilePreviewKind(file)).toBe(expected);
  });
});

describe("ThreadFeed previews", () => {
  it("opens a tapped workspace image on its own gallery page, in message order", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("message-1");
    const timestamp = "2026-10-20T00:00:00.000Z";
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(ThreadFeed, {
            environmentId: EnvironmentId.make("environment-1"),
            threadId,
            detailRef: null,
            threadTitle: "preview",
            workspaceRoot: "/repo",
            feed: [
              {
                type: "message",
                id: messageId,
                createdAt: timestamp,
                message: {
                  id: messageId,
                  role: "assistant",
                  text: "![Red](./red.png)\n\n![Blue](./blue.png)",
                  attachments: [],
                  createdAt: timestamp,
                  updatedAt: timestamp,
                  runId: null,
                  streaming: false,
                  visibility: "local",
                  sourceThreadId: threadId,
                },
              },
            ],
            queuedMessages: [],
            dispatchingMessageId: null,
            onEditPendingMessage: null,
            contentPresentation: { kind: "ready" },
            latestRun: null,
            activeWorkStartedAt: null,
            listRef: { current: null },
            freeze: { value: false } as Parameters<typeof ThreadFeed>[0]["freeze"],
            contentInsetEndAdjustment: { value: 0 } as Parameters<
              typeof ThreadFeed
            >[0]["contentInsetEndAdjustment"],
            anchorMessageId: null,
            keyboardOffset: 0,
          }),
        ),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>(`[aria-label="Red"]`)!.click(),
      );
      const preview = container.querySelector("[data-file-preview]");
      expect(preview?.getAttribute("data-selected-path")).toBe("/repo/./red.png");
      expect(preview?.getAttribute("data-gallery")).toBe(
        JSON.stringify(["/repo/./red.png", "/repo/./blue.png"]),
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
});
