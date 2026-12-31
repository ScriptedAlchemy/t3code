import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const { Children, loaded, page, alert, rules } = rs.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
  page: {} as {
    navigation?: unknown;
    onNavigationBlocked?: (url: string) => void;
    onSubmit?: (value: string) => void;
    loadUrl: string[];
  },
  alert: rs.fn(),
  rules: { navigation: undefined as unknown },
}));

import { browserNavigationPolicy } from "@t3tools/client-runtime/pluginRuntime/browser";
import { compileBrowserOriginPolicy } from "@t3tools/plugin-api/ui-release";
rs.mock("react-native", () => ({ View: Children }));
rs.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
rs.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: rs.fn() }) }));
rs.mock("../../components/ui/AppText", () => ({ AppText: Children }));
rs.mock("../../components/ui/Dialog", () => ({ alert }));
rs.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
rs.mock("../../state/entities", () => ({ useEnvironmentPreviewTunnelOff: () => false }));
rs.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
// The rules themselves are tested in client-runtime; these tests follow them to the webview.
rs.mock("../plugins/usePluginRuntimeContributions", () => ({
  usePluginRuntimeSelection: () => ({
    status: "read",
    contributions: [],
    navigation: rules.navigation ?? browserNavigationPolicy({ format: 1, plugins: [] }),
  }),
}));
rs.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    bar: { onSubmit: (value: string) => void };
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => {
    page.onSubmit = props.bar.onSubmit;
    return <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>;
  },
}));
rs.mock("./TunnelWebView", () => ({
  TunnelWebView: (props: {
    url: string;
    navigation: unknown;
    onNavigationBlocked: (url: string) => void;
    ref?: { current: { loadUrl: (url: string) => void } | null };
  }) => {
    if (props.ref) props.ref.current = { loadUrl: (url) => page.loadUrl.push(url) };
    loaded.push(props.url);
    page.navigation = props.navigation;
    page.onNavigationBlocked = props.onNavigationBlocked;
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

it("keeps the environment's denied origins out of this device's webview", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  rules.navigation = compileBrowserOriginPolicy([
    {
      enabled: true,
      release: {
        contributions: [{ kind: "browser.navigation.deny", origins: ["https://blocked.example"] }],
      },
    },
  ]);
  page.loadUrl = [];
  const root = createRoot(document.createElement("div"));
  const show = (url: string) => {
    loaded.length = 0;
    act(() =>
      root.render(<LocalPreviewRouteScreen route={{ params: { environmentId: "env-1", url } }} />),
    );
    return loaded.at(-1);
  };

  try {
    expect(show("https://blocked.example/a")).toBe("");
    expect(show("https://docs.example/a")).toBe("https://docs.example/a");
    // The webview refuses links, redirects and frames to the same origins natively.
    expect(page.navigation).toEqual({
      deniedOrigins: ["https://blocked.example"],
      blocksAll: false,
    });

    alert.mockClear();
    act(() => page.onSubmit!("https://blocked.example/b"));
    expect(page.loadUrl).toEqual([]);
    expect(alert).toHaveBeenCalledTimes(1);
    act(() => page.onSubmit!("https://docs.example/b"));
    expect(page.loadUrl).toEqual(["https://docs.example/b"]);

    alert.mockClear();
    act(() => page.onNavigationBlocked!("https://blocked.example/frame"));
    act(() => page.onNavigationBlocked!("https://blocked.example/frame"));
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenLastCalledWith(
      "Could not open this address",
      "A browser extension blocked this address",
    );

    // Unread rules refuse every address, and the user is told why rather than blaming an extension.
    rules.navigation = browserNavigationPolicy(undefined);
    show("https://docs.example/a");
    alert.mockClear();
    act(() => page.onSubmit!("https://docs.example/c"));
    expect(page.loadUrl).toEqual(["https://docs.example/b"]);
    expect(alert).toHaveBeenCalledWith(
      "Could not open this address",
      "This environment's browser extension rules could not be read, so no address opens until they are.",
    );
  } finally {
    act(() => root.unmount());
    rules.navigation = undefined;
  }
});
