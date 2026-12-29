import { act, createContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, rs } from "@rstest/core";

const header = rs.hoisted(() => ({ options: {} as Record<string, unknown> }));

rs.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => props.children,
}));
rs.mock("gt-react-native", () => ({
  useGT: () => (text: unknown) => String(text),
  useLocale: () => "en",
  useMessages: () => (message: string) => message,
}));
rs.mock("@react-navigation/native", () => ({
  NavigationContext: createContext(undefined),
  NavigationRouteContext: createContext(undefined),
}));
// Like React Navigation's setOptions, each write merges over the screen's earlier options.
rs.mock("../../native/StackHeader", () => ({
  NativeStackScreenOptions: (props: { readonly options: Record<string, unknown> }) => {
    header.options = { ...header.options, ...props.options };
    return null;
  },
  useScreenOptionsWriter: () => null,
}));
rs.mock("./Toolbar", () => {
  const Toolbar = () => null;
  return { Toolbar: Object.assign(Toolbar, { Button: () => null, Custom: () => null }) };
});
rs.mock("./AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("./nativeHeaderMenu.ios", () => ({ createNativeHeaderMenu: () => null }));
rs.mock("./ScreenHeaderButton", () => ({ ScreenHeaderButton: () => null }));
rs.mock("./useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
rs.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
rs.mock("../../native/native-layout-metrics", () => ({ useDeviceType: () => "phone" }));
rs.mock("../../native/TitleMenuTapArea.ios", () => ({ TitleMenuTapArea: () => null }));
rs.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));
rs.mock("../../features/layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
rs.mock("../../features/layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
rs.mock("../../features/layout/inspector-bar-store", () => ({
  InspectorCloseContext: createContext(null),
}));
rs.mock("../../features/layout/native-mail-search-toolbar", () => ({
  createNativeMailSearchToolbarItem: () => null,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED: false,
}));
rs.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar";

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  header.options = {};
});

it("turns swipe-back on again when a guarded form has nothing left to lose", () => {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const appBarRoot = createRoot(document.createElement("div"));
  root = appBarRoot;
  const render = (guardBack: boolean) =>
    act(() =>
      appBarRoot.render(<AppBar title="Edit task" onBack={() => {}} guardBack={guardBack} />),
    );

  render(true);
  expect(header.options).toMatchObject({ gestureEnabled: false, headerBackVisible: false });

  render(false);
  expect(header.options).toMatchObject({ gestureEnabled: true, headerBackVisible: true });
});
