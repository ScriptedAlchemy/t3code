import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const { Children, loaded } = rs.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
}));

import { browserNavigationPolicy } from "@t3tools/client-runtime/pluginRuntime/browser";
rs.mock("react-native", () => ({ View: Children }));
rs.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
rs.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: rs.fn() }) }));
rs.mock("../../components/ui/AppText", () => ({ AppText: Children }));
rs.mock("../../components/ui/Dialog", () => ({ alert: rs.fn() }));
rs.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
rs.mock("../../state/entities", () => ({ useEnvironmentPreviewTunnelOff: () => false }));
rs.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
// The environment serves no browser deny rules here; the rules themselves are tested in client-runtime.
rs.mock("../plugins/usePluginRuntimeContributions", () => ({
  usePluginRuntimeSelection: () => ({
    status: "read",
    contributions: [],
    navigation: browserNavigationPolicy({ format: 1, plugins: [] }),
  }),
}));
rs.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>,
}));
rs.mock("./TunnelWebView", () => ({
  TunnelWebView: ({ url }: { url: string }) => {
    loaded.push(url);
    return null;
  },
}));

import { LocalPreviewRouteScreen } from "./LocalPreviewRouteScreen";

it("gives the webview only web addresses from the route, on open and on a later link", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const show = (url: string) => {
    loaded.length = 0;
    act(() =>
      root.render(<LocalPreviewRouteScreen route={{ params: { environmentId: "env-1", url } }} />),
    );
    return loaded.at(-1);
  };

  try {
    expect(show("http://0.0.0.0:5173/app")).toBe("http://localhost:5173/app");
    expect(show("javascript:document.title='x'")).toBe("");
    expect(show("https://example.com/docs")).toBe("https://example.com/docs");
    expect(show("file:///data/local/tmp/a.html")).toBe("");
    expect(show("intent://example.com#Intent;scheme=http;end")).toBe("");
  } finally {
    act(() => root.unmount());
  }
});
