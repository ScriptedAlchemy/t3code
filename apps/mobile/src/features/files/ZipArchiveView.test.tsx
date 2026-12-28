import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";
import type { ServerConfig } from "@t3tools/contracts/server";

import type { ZipTreeRow } from "@t3tools/client-runtime/zip/tree";

const files = rs.hoisted(() => new Map<string, Uint8Array>());
const fetchArchive = rs.hoisted(() =>
  rs.fn<() => Promise<Pick<Response, "ok" | "headers" | "body">>>(),
);
const navigation = rs.hoisted(() => ({ remove: null as (() => void) | null }));
const server = rs.hoisted(() => ({
  capabilities: { repositoryIdentity: false } as ServerConfig["environment"]["capabilities"],
  refresh: rs.fn(async () => "file:///first.zip"),
}));

rs.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({ environment: { capabilities: server.capabilities } }),
}));
rs.mock("../../state/assets", () => ({
  useNewSession: () => undefined,
  useRefreshAssetUrl: () => server.refresh,
  useFreshAssetUrl: () => AsyncResult.success({ url: "file:///first.zip", authorizedAt: 0 }),
}));

rs.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    ScrollView: Slot,
    ActivityIndicator: () => null,
    Platform: { OS: "ios" },
    Keyboard: { dismiss: rs.fn() },
    Pressable: (props: {
      readonly children?: ReactNode;
      readonly accessibilityLabel?: string;
      readonly disabled?: boolean;
      readonly onPress?: () => void;
    }) => (
      <button
        aria-label={props.accessibilityLabel}
        disabled={props.disabled}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    ),
    TextInput: (props: {
      readonly accessibilityLabel?: string;
      readonly value: string;
      readonly onChangeText: (value: string) => void;
    }) => (
      <input
        aria-label={props.accessibilityLabel}
        value={props.value}
        onChange={(event) => props.onChangeText(event.target.value)}
      />
    ),
  };
});
rs.mock("@legendapp/list/react-native", () => ({
  LegendList: (props: {
    readonly data: ZipTreeRow[];
    readonly ListHeaderComponent: ReactNode;
    readonly ListEmptyComponent: ReactNode;
    readonly keyExtractor: (row: ZipTreeRow) => string;
    readonly renderItem: (input: { item: ZipTreeRow }) => ReactNode;
  }) => (
    <div>
      {props.ListHeaderComponent}
      {props.data.length === 0 ? props.ListEmptyComponent : null}
      {props.data.map((item) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
      ))}
    </div>
  ),
}));
rs.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  Paths: { document: { uri: "file:///documents" } },
  File: class {
    constructor(private readonly uri: string) {}
    get exists() {
      return false;
    }
    get size() {
      return files.get(this.uri)?.byteLength ?? null;
    }
    async arrayBuffer() {
      const bytes = files.get(this.uri);
      if (!bytes) throw new Error(`Missing ZIP fixture: ${this.uri}`);
      return Uint8Array.from(bytes).buffer;
    }
  },
}));
rs.mock("expo/fetch", () => ({ fetch: fetchArchive }));
rs.mock("expo-crypto", () => ({ randomUUID: rs.fn() }));
rs.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ canGoBack: () => false }),
  usePreventRemove: (enabled: boolean, remove: () => void) => {
    navigation.remove = enabled ? remove : null;
  },
}));
rs.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
rs.mock("../../components/ui/AppBar", () => {
  interface Item {
    readonly id: string;
    readonly title?: string;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly items?: ReadonlyArray<Item>;
  }
  const renderItems = (items: ReadonlyArray<Item>): ReactNode =>
    items.map((item) =>
      item.items ? (
        renderItems(item.items)
      ) : (
        <button key={item.id} disabled={item.disabled} onClick={item.onPress}>
          {item.title}
        </button>
      ),
    );
  return {
    AppBar: (props: {
      readonly menus?: ReadonlyArray<{ readonly items: ReadonlyArray<Item> }>;
    }) => <div>{props.menus?.map((menu) => renderItems(menu.items))}</div>,
  };
});
rs.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useContentBottomInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
rs.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../../components/ui/Progress", () => ({ Progress: () => null }));
rs.mock("../../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
rs.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
rs.mock("../../lib/copyTextWithHaptic", () => ({}));
rs.mock("./SourceFileSurface", () => ({
  SourceFileSurface: (props: { readonly contents: string }) => <pre>{props.contents}</pre>,
}));
rs.mock("./AudioFilePreview", () => ({ AudioFilePreview: () => null }));
rs.mock("./EpubFilePreview", () => ({ EpubFilePreview: () => null }));
rs.mock("./FileMarkdownPreview", () => ({ FileMarkdownPreview: () => null }));
rs.mock("./WorkspaceFileWebPreview", () => ({ WorkspaceFileWebPreview: () => null }));
rs.mock("../threads/HtmlRenderWebView", () => ({ HtmlRenderWebView: () => null }));
rs.mock("../voice-input/VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => ({ pendingSendOwnerKey: null }),
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { codeWordBreak: false },
    themeVariables: { "--color-icon": "#000000" },
    setCodeWordBreak: () => {},
  }),
}));

import { ZipArchiveView } from "./ZipArchiveView";
import { AttachmentFileScreen } from "./AttachmentFileScreen";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerDraftsAtom } from "../../state/use-composer-drafts";

function setup() {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // boundedZip yields on setTimeout once a slow runner spends 50ms reading, so settle drives both.
  rs.useFakeTimers({ toFake: ["setImmediate", "clearImmediate", "setTimeout", "clearTimeout"] });
  files.clear();
  navigation.remove = null;
  server.capabilities = { repositoryIdentity: false };
  server.refresh.mockClear();
  appAtomRegistry.set(composerDraftsAtom, {});
  files.set(
    "file:///first.zip",
    Uint8Array.from(
      atob(
        "UEsDBBQAAAAAAAAAIVyzyFShFgAAABYAAAAJAAAAZmlyc3QudHh0Rmlyc3QgYXJjaGl2ZSBjb250ZW50c1BLAQIUAxQAAAAAAAAAIVyzyFShFgAAABYAAAAJAAAAAAAAAAAAAACAAQAAAABmaXJzdC50eHRQSwUGAAAAAAEAAQA3AAAAPQAAAAAA",
      ),
      (character) => character.charCodeAt(0),
    ),
  );

  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    files.clear();
    rs.useRealTimers();
    rs.unstubAllGlobals();
  });
  const props: ComponentProps<typeof ZipArchiveView> = {
    name: "archive.zip",
    subtitle: "ZIP",
    sizeBytes: 0,
    uri: "file:///first.zip",
    isLocal: true,
    refresh: async () => null,
    environmentId: null,
    draftKey: null,
    maxAttachmentBytes: undefined,
    onSave: () => {},
    onRemove: null,
  };
  return {
    container,
    root,
    props,
    render: async (input = props) => {
      await act(async () => root.render(<ZipArchiveView {...input} />));
    },
    settle: async (assert: () => void) => {
      await act(async () => rs.runAllTimersAsync());
      assert();
    },
  };
}

it("opens an oversized ZIP chat attachment after the user confirms", async () => {
  const screen = setup();
  server.capabilities = {
    repositoryIdentity: false,
    attachmentUploads: true,
    fileAttachments: { maxUploadBytes: 1024 },
  };
  const archive = Uint8Array.from(files.get("file:///first.zip")!);
  fetchArchive.mockImplementation(async () => ({
    ok: true,
    headers: new Headers({ "content-length": String(archive.byteLength) }),
    body: new Response(archive).body,
  }));
  await act(async () =>
    screen.root.render(
      <AttachmentFileScreen
        route={{
          params: {
            environmentId: "environment-1",
            threadId: "thread-1",
            attachmentId: "attachment-1",
            name: "archive.zip",
            mimeType: "application/zip",
            sizeBytes: String(51 * 1024 * 1024),
          },
        }}
      />,
    ),
  );
  await screen.settle(() =>
    expect(screen.container.textContent).toContain("This file is too large to preview."),
  );
  expect(screen.container.textContent).toContain("51.0 MB");
  expect(fetchArchive).not.toHaveBeenCalled();
  const load = Array.from(screen.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Load anyway",
  );
  expect(load).toBeDefined();
  await act(async () => load!.click());
  await screen.settle(() =>
    expect(screen.container.querySelector('[aria-label="first.txt"]')).not.toBeNull(),
  );
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="first.txt"]')!.click(),
  );
  await screen.settle(() =>
    expect(screen.container.querySelector("pre")?.textContent).toBe("First archive contents"),
  );
  const add = Array.from(screen.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Add to chat",
  );
  expect(add?.disabled).toBe(false);
});
