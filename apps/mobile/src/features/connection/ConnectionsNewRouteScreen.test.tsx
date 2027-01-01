import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const { Children, harness } = rs.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: rs.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: rs.fn(),
      dispatch: rs.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: rs.fn(),
    haptics: rs.fn(async () => {}),
  },
}));

rs.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: Children,
  Pressable: Children,
  Linking: { openSettings: rs.fn() },
  StyleSheet: { absoluteFill: {} },
}));
rs.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
rs.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
rs.mock("@react-navigation/native", () => ({
  StackActions: { replace: rs.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
rs.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
rs.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
rs.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, rs.fn()],
}));
rs.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
rs.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
rs.mock("../../components/ui/Dialog", () => ({ alert: rs.fn() }));
rs.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
rs.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
rs.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
rs.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
rs.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
rs.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: rs.fn(),
}));
rs.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
rs.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
rs.mock("../layout/account-presentation", () => ({ openAccount: rs.fn() }));
rs.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
rs.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
rs.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
rs.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: rs.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: rs.fn(),
    onRemoveEnvironmentPress: rs.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  rs.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "https://host.example.ts.net:8443/pair#token=other-pairing-code");
    expect(address.value).toBe("https://host.example.ts.net:8443");
    expect(code.value).toBe("other-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});
