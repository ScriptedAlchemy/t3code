import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppStateStatus } from "react-native";
import { expect, it, rs } from "@rstest/core";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const mocks = rs.hoisted(() => ({
  focused: true,
  appState: "active" as AppStateStatus,
  appStateListeners: new Set<(state: AppStateStatus) => void>(),
  players: [] as ReturnType<typeof createPlayer>[],
  refresh: rs.fn<() => Promise<string | null>>(),
  replace: rs.fn<() => Promise<void>>(),
  thumbnail: rs.fn<(key: string, source: unknown, signal: AbortSignal) => Promise<null>>(),
}));
rs.mock("@react-navigation/native", () => ({ useIsFocused: () => mocks.focused }));
rs.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { absoluteFill: {} },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  AppState: {
    get currentState() {
      return mocks.appState;
    },
    addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
      mocks.appStateListeners.add(listener);
      return { remove: () => mocks.appStateListeners.delete(listener) };
    },
  },
}));
rs.mock("expo", () => {
  const { useSyncExternalStore } = react2;
  return {
    requireOptionalNativeModule: () => null,
    useEvent: (player: ReturnType<typeof createPlayer>, event: string, initial: unknown) => {
      const playing = useSyncExternalStore(player.subscribe, () => player.playing);
      return event === "playingChange" ? { isPlaying: playing } : initial;
    },
  };
});
rs.mock("expo/fetch", () => ({ fetch: rs.fn() }));
rs.mock("expo-video", () => {
  const { useState } = react2;
  return {
    useVideoPlayer: (
      _source: unknown,
      initialize: (player: ReturnType<typeof createPlayer>) => void,
    ) =>
      useState(() => {
        const player = createPlayer();
        initialize(player);
        mocks.players.push(player);
        return player;
      })[0],
    VideoView: (props: { onFullscreenEnter: () => void; onFullscreenExit: () => void }) => (
      <div aria-label="Video">
        <button aria-label="Enter fullscreen" onClick={props.onFullscreenEnter} />
        <button aria-label="Exit fullscreen" onClick={props.onFullscreenExit} />
      </div>
    ),
  };
});
rs.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: rs.fn() },
  setAudioModeAsync: rs.fn().mockResolvedValue(undefined),
  setIsAudioActiveAsync: rs.fn().mockResolvedValue(undefined),
}));
rs.mock("expo-image", () => ({ Image: () => null }));
rs.mock("../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
rs.mock("../components/MediaActionsMenu", () => ({
  MediaActionsMenu: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../state/mediaActions", () => ({
  useMediaActions: () => ({ actions: [], sharing: false }),
}));
rs.mock("../state/assets", () => ({
  useAssetUrlState: () => ({ _tag: "Success", url: "https://media.example/clip.mp4" }),
  useRefreshAssetUrl: () => mocks.refresh,
}));
rs.mock("./localAttachmentPreview", () => ({ loadLocalAttachmentPreview: rs.fn() }));
rs.mock("./videoThumbnails", () => ({
  cachedVideoThumbnail: () => null,
  loadVideoThumbnail: mocks.thumbnail,
}));
rs.mock("../components/ui/FilePreviewGallery", () => ({
  useFilePreviewGallery: () => (value: unknown) => value,
}));
rs.mock("../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
rs.mock("../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
rs.mock("../features/threads/ThreadMarkdownImage", () => ({ ThreadMarkdownImageView: () => null }));

import {
  ThreadMarkdownVideo,
  ThreadMediaVisibleContext,
} from "../features/threads/ThreadMarkdownVideo";
import {
  PullRequestMedia,
  PullRequestMediaContext,
  PullRequestMediaVisibleContext,
} from "../features/pull-requests/PullRequestMedia";
import { MediaVideoPlayer } from "../components/MediaVideoPlayer";
import * as react2 from "react" with { rstest: "importActual" };

function createPlayer() {
  let playing = false;
  const listeners = new Set<() => void>();
  const playingListeners = new Set<(event: { isPlaying: boolean }) => void>();
  const setPlaying = (next: boolean) => {
    playing = next;
    for (const listener of listeners) listener();
    for (const listener of playingListeners) listener({ isPlaying: next });
  };
  return {
    currentTime: 0,
    status: "readyToPlay",
    get playing() {
      return playing;
    },
    play: rs.fn(() => setPlaying(true)),
    pause: rs.fn(() => setPlaying(false)),
    replaceAsync: rs.fn(() => mocks.replace()),
    addListener(event: string, listener: (event: { isPlaying: boolean }) => void) {
      if (event === "playingChange") playingListeners.add(listener);
      return { remove: () => playingListeners.delete(listener) };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function setup(kind: "thread" | "PR" | "files", compact = false) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.focused = true;
  mocks.appState = "active";
  mocks.players = [];
  mocks.appStateListeners.clear();
  mocks.refresh.mockReset().mockResolvedValue("https://media.example/clip.mp4");
  mocks.replace.mockReset().mockResolvedValue();
  mocks.thumbnail.mockReset().mockResolvedValue(null);
  const container = document.createElement("div");
  const root = createRoot(container);
  // Configured like the app's registry: the React default keeps unmounted atoms for 400ms,
  // which would hold thumbnail loads open across renders and tests.
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("test");
  return {
    render(visible = true) {
      if (kind === "files") mocks.focused = visible;
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            {kind === "files" ? (
              <MediaVideoPlayer
                name="clip.mp4"
                thumbnailKey="workspace-video:test"
                uri="https://media.example/clip.mp4"
                fitToVideo
                visible={visible}
                resolvePlaybackUri={mocks.refresh}
              />
            ) : kind === "thread" ? (
              <ThreadMediaVisibleContext value={visible}>
                <ThreadMarkdownVideo
                  source={{
                    type: "media",
                    name: "clip.mp4",
                    mimeType: "video/mp4",
                    environmentId,
                    resource: {
                      _tag: "github-media",
                      cwd: "/project",
                      url: "https://github.com/user-attachments/assets/video",
                    },
                  }}
                />
              </ThreadMediaVisibleContext>
            ) : (
              <PullRequestMediaContext value={{ environmentId, cwd: "/project" }}>
                <PullRequestMediaVisibleContext value={visible}>
                  <PullRequestMedia
                    url="https://github.com/user-attachments/assets/video"
                    kind="video"
                    compact={compact}
                  />
                </PullRequestMediaVisibleContext>
              </PullRequestMediaContext>
            )}
          </RegistryContext.Provider>,
        ),
      );
    },
    async open() {
      const button = container.querySelector("button");
      expect(button).not.toBeNull();
      await act(async () => button!.click());
      expect(mocks.players).toHaveLength(1);
      return mocks.players[0]!;
    },
    fullscreen(open: boolean) {
      const button = container.querySelector<HTMLButtonElement>(
        `[aria-label="${open ? "Enter" : "Exit"} fullscreen"]`,
      );
      expect(button).not.toBeNull();
      act(() => button!.click());
    },
    appState(state: AppStateStatus) {
      mocks.appState = state;
      act(() => {
        for (const listener of mocks.appStateListeners) listener(state);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it.each(["thread"] as const)(
  "retains the %s player and position while hidden and requires deliberate resume",
  async (kind) => {
    using screen = setup(kind);
    screen.render();
    const player = await screen.open();
    expect(player.playing).toBe(true);
    player.currentTime = 37;
    screen.render(false);
    expect(player.playing).toBe(false);
    screen.render(true);
    expect(mocks.players).toEqual([player]);
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(37);
    expect(player.playing).toBe(false);
  },
);

it("pauses on screen blur and app inactivity without resuming on return", async () => {
  using screen = setup("thread");
  screen.render();
  const player = await screen.open();
  for (const reason of ["blur", "inactive", "background"] as const) {
    act(() => player.play());
    player.currentTime = 37;
    if (reason === "blur") {
      mocks.focused = false;
      screen.render();
    } else screen.appState(reason);
    expect(player.playing, reason).toBe(false);
    mocks.focused = true;
    screen.appState("active");
    screen.render();
    expect(player.playing, reason).toBe(false);
    expect(player.currentTime).toBe(37);
  }
  expect(player.replaceAsync).toHaveBeenCalledTimes(1);
});
