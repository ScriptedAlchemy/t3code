import * as actualGtReactNative from "gt-react-native" with { rstest: "importActual" };
import { sourceGT } from "../i18n/testing.ts";
import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  sessions: new Map<string, Pick<AuthSessionState, "authenticated" | "scopes">>(),
  refresh: rs.fn(),
  download: rs.fn(),
  downloadPreview: rs.fn(),
  saveImage: rs.fn(),
  shareLocal: rs.fn(),
  shareDraft: rs.fn(),
  navigate: rs.fn(),
  copy: rs.fn(),
  toast: rs.fn(),
}));

rs.mock("react", () => ({
  useEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useState: <A>(initial: A) => [initial, () => {}],
}));
rs.mock("react-native", () => ({
  Alert: { alert: rs.fn() },
  Platform: { OS: "android" },
  ToastAndroid: { show: state.toast, SHORT: 0 },
}));
rs.mock("gt-react-native", () => {
  const gt = actualGtReactNative;
  // The testing entry renders the English source with no provider and no React.
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mSource };
});
rs.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
rs.mock("./markdownLinks", () => ({
  normalizeNativeMarkdownUrl: (uri: string) => uri,
}));
rs.mock("../state/assets", () => ({
  useRefreshAssetUrl: (environmentId: string, resource: unknown) => () =>
    state.refresh(environmentId, resource),
}));
rs.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
rs.mock("../state/query", () => ({
  useEnvironmentQuery: (environmentId: string) => ({
    data: state.sessions.get(environmentId) ?? null,
    error: null,
  }),
}));
rs.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (environmentId: string) => {
      const session = state.sessions.get(environmentId);
      return session === undefined ? AsyncResult.initial() : AsyncResult.success(session);
    },
  },
}));
rs.mock("./attachmentDownload", () => ({
  downloadAndShareAttachment: state.download,
  downloadAttachmentForPreview: state.downloadPreview,
  shareLocalAttachment: state.shareLocal,
}));
rs.mock("./saveToMediaLibrary", () => ({
  mediaLibraryKind: (mimeType: string) =>
    mimeType === "image/png" ? "image" : mimeType === "video/mp4" ? "video" : null,
  saveToMediaLibrary: state.saveImage,
}));
rs.mock("expo-haptics", () => ({
  notificationAsync: async () => {},
  NotificationFeedbackType: { Success: "success" },
}));
rs.mock("./copyTextWithHaptic", () => ({ copyTextWithHaptic: state.copy }));
rs.mock("./localAttachmentPreview", () => ({
  loadLocalAttachmentPreview: async () => ({ share: state.shareDraft, dispose: rs.fn() }),
}));

import { useMediaActions } from "../state/mediaActions";
import type { MediaActionsSource } from "./mediaActionsSource";

const environmentId = EnvironmentId.make("media-environment");
const otherEnvironmentId = EnvironmentId.make("other-environment");
const threadId = ThreadId.make("media-thread");
const granted: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [AuthFilesystemReadScope],
};
const denied: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [],
};

function hostSource(_tag: "workspace-file" | "media-file" = "media-file"): MediaActionsSource {
  return {
    environmentId,
    threadId,
    resource: { _tag, threadId, path: "/repo/image.png" },
    reference: { kind: "file", path: "/repo/image.png", relativePath: "image.png" },
    name: "image.png",
    mimeType: "image/png",
  };
}

beforeEach(() => {
  state.sessions.clear();
  state.sessions.set(environmentId, denied);
  state.refresh.mockReset().mockResolvedValue("https://host.test/image.png");
  state.download.mockReset().mockResolvedValue(undefined);
  state.downloadPreview.mockReset();
  state.saveImage.mockReset().mockResolvedValue(undefined);
  state.shareLocal.mockReset().mockResolvedValue(undefined);
  state.shareDraft.mockReset().mockResolvedValue(undefined);
  state.navigate.mockReset();
  state.copy.mockReset();
});

it.each(["media-file"] as const)(
  "blocks denied %s sharing and file opening while preserving path copying",
  async (_tag) => {
    const media = useMediaActions(hostSource(_tag));
    await media.share();
    media.actions.find(({ id }) => id === "open-file")!.run();
    media.actions.find(({ id }) => id === "copy-full-path")!.run();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.copy).toHaveBeenCalledWith("/repo/image.png");
    expect(media.actions.find(({ id }) => id === "save")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "save-to-library")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "open-file")?.disabled).toBe(true);
  },
);

it.each([false, true])("uses the media environment's grant (allowed: %s)", async (allowed) => {
  state.sessions.set(environmentId, allowed ? granted : denied);
  state.sessions.set(otherEnvironmentId, allowed ? denied : granted);

  await useMediaActions(hostSource()).share();

  expect(state.refresh).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(state.download).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it.each(["https://cdn.test/image.png", "file:///device/image.png"])(
  "shares direct media without a host grant: %s",
  async (uri) => {
    await useMediaActions({ uri, name: "image.png", mimeType: "image/png" }).share();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(uri.startsWith("file:") ? state.shareLocal : state.download).toHaveBeenCalledOnce();
  },
);

it("saves a host image from its downloaded file, then removes the file", async () => {
  state.sessions.set(environmentId, granted);
  const disposed = Promise.withResolvers<void>();
  state.downloadPreview.mockResolvedValue({
    uri: "file:///cache/image.png",
    dispose: disposed.resolve,
  });

  useMediaActions(hostSource())
    .actions.find(({ id }) => id === "save-to-library")!
    .run();
  await disposed.promise;

  expect(state.downloadPreview).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://host.test/image.png" }),
  );
  expect(state.saveImage).toHaveBeenCalledWith("file:///cache/image.png", "image/png", "image.png");
});
