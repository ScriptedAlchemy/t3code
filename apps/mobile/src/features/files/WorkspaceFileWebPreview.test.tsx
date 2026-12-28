import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

interface LoadHandlers {
  readonly onLoadStart: () => void;
  readonly onLoadProgress: (event: { nativeEvent: { progress: number; url: string } }) => void;
  readonly onLoadEnd: () => void;
}

const webView = rs.hoisted(() => ({
  shouldStartLoad: null as ShouldStartLoad | null,
  load: null as LoadHandlers | null,
}));
const platform = rs.hoisted(() => ({ OS: "android" }));
const openURL = rs.hoisted(() => rs.fn(async () => {}));

rs.mock("react-native", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  return {
    View: Slot,
    Text: Slot,
    Platform: platform,
    Linking: { openURL },
  };
});
rs.mock("expo-file-system", () => ({ File: rs.fn() }));
rs.mock("react-native-webview", () => ({
  WebView: (props: LoadHandlers & { readonly onShouldStartLoadWithRequest: ShouldStartLoad }) => {
    webView.shouldStartLoad = props.onShouldStartLoadWithRequest;
    webView.load = props;
    return null;
  },
}));
rs.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
rs.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
rs.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
rs.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
rs.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
rs.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useUnadjustedBottomInset: () => 0,
}));
rs.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
rs.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: rs.fn() }));
rs.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("hands top-frame links to other sites to the system browser", async () => {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    rs.unstubAllGlobals();
  });
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = webView.shouldStartLoad!;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

it("reports a page that iOS cut while it loaded, but no page that finished", async () => {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rs.useFakeTimers();
  platform.OS = "ios";
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    platform.OS = "android";
    rs.useRealTimers();
    rs.unstubAllGlobals();
  });
  const url = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  const onLoadError = rs.fn();
  act(() => root.render(<WorkspaceFileWebPreview uri={url} onLoadError={onLoadError} />));
  const progress = (value: number) =>
    webView.load!.onLoadProgress({ nativeEvent: { progress: value, url } });

  act(() => {
    webView.load!.onLoadStart();
    progress(0.5);
    progress(1);
    webView.load!.onLoadEnd();
  });
  // A frame that the finished page adds later.
  act(() => progress(1));
  act(() => rs.advanceTimersByTime(5_000));
  expect(onLoadError).not.toHaveBeenCalled();

  act(() => {
    webView.load!.onLoadStart();
    // The page changes its own address while it loads.
    webView.load!.onLoadEnd();
    progress(1);
  });
  act(() => rs.advanceTimersByTime(5_000));
  expect(onLoadError).toHaveBeenCalledTimes(1);
});
