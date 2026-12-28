import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { StackHeaderConfigProps, StackHeaderMenuElementIOS } from "react-native-screens";
import { expect, it, rs } from "@rstest/core";

const bridge = rs.hoisted(() => ({ ios: undefined as StackHeaderConfigProps["ios"] }));
const screen = rs.hoisted(() => ({ options: {} as Record<string, unknown> }));

rs.mock("@react-navigation/native", () => ({
  NavigationRouteContext: actualReact.createContext(undefined),
  NavigationContext: actualReact.createContext({
    setOptions: (options: Record<string, unknown>) => {
      screen.options = { ...screen.options, ...options };
    },
  }),
  useRoute: () => ({ key: "thread", name: "Thread", params: {} }),
}));

rs.mock("react-native", () => ({ StyleSheet: { flatten: (style: unknown) => style } }));
rs.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: rs.fn() },
  useKeyboardState: () => false,
}));
rs.mock("../lib/useMobileNavigationTheme", () => ({
  useMobileNavigationTheme: () => ({ colors: { card: "white" } }),
}));
rs.mock("./native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeLayoutMetrics: () => null,
}));
rs.mock("react-native-screens", () => ({
  Stack: {
    HeaderConfig: ({ ios }: StackHeaderConfigProps) => {
      bridge.ios = ios;
      return null;
    },
  },
}));

import { NativeHeaderToolbar } from "./NativeHeaderToolbar";
import { V5StackHeader } from "./V5StackHeader.ios";
import * as actualReact from "react" with { rstest: "importActual" };

it.each(["leadingItems", "trailingItems", "toolbarItems"] as const)(
  "updates native enabled state after permissions change in %s",
  (placement) => {
    bridge.ios = undefined;
    rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const onPress = () => {};
    try {
      for (const disabled of [true, false, undefined, true]) {
        const items: NativeStackHeaderItem[] = [
          { type: "button", label: "Files", disabled, onPress },
          {
            type: "menu",
            label: "Terminal",
            disabled,
            menu: { items: [{ type: "action", label: "Open terminal", onPress }] },
          },
        ];
        act(() =>
          root.render(
            <V5StackHeader
              canGoBack={false}
              options={{
                unstable_headerLeftItems: () => (placement === "leadingItems" ? items : []),
                unstable_headerRightItems: () => (placement === "trailingItems" ? items : []),
                unstable_headerToolbarItems: () => (placement === "toolbarItems" ? items : []),
              }}
            />,
          ),
        );
        const nativeItems = (bridge.ios as StackHeaderConfigProps["ios"])?.[placement];
        expect(nativeItems).toHaveLength(2);
        for (const item of nativeItems ?? []) {
          if (item.type !== "item" || "render" in item)
            throw new Error("Expected a native bar item");
          // RNSHeaderContentFactory sets UIBarButtonItem.enabled to !item.disabled.
          expect(!item.disabled).toBe(!disabled);
        }
      }
    } finally {
      act(() => root.unmount());
      rs.unstubAllGlobals();
    }
  },
);

it("runs an open menu's row by its own action after rows are removed, moved or restored", () => {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const header = createRoot(document.createElement("div"));
  const ran: string[] = [];
  const commit = (version: string, ids: string[], leadingButton: boolean) => {
    act(() =>
      root.render(
        <NativeHeaderToolbar placement="right">
          {leadingButton ? <NativeHeaderToolbar.Button label="Files" /> : null}
          <NativeHeaderToolbar.Menu title="Git">
            {ids.map((id) => (
              <NativeHeaderToolbar.MenuAction key={id} onPress={() => ran.push(`${id} ${version}`)}>
                {id}
              </NativeHeaderToolbar.MenuAction>
            ))}
          </NativeHeaderToolbar.Menu>
        </NativeHeaderToolbar>,
      ),
    );
    act(() => header.render(<V5StackHeader canGoBack={false} options={screen.options} />));
  };
  const rows = () =>
    ((bridge.ios as StackHeaderConfigProps["ios"])?.trailingItems ?? []).flatMap(
      (item): StackHeaderMenuElementIOS[] =>
        item.type === "item" && "menu" in item ? [...(item.menu?.children ?? [])] : [],
    );
  // RNSStackHeaderMenuCoordinator reports only the id; StackHeaderConfig finds it in current menus.
  const press = (id: string) => {
    ran.length = 0;
    const row = rows().find((candidate) => candidate.id === id);
    if (row?.type === "menuItem") row.onPress?.();
    return ran;
  };
  try {
    commit("v1", ["review", "merge-back", "more"], true);
    const [review, mergeBack, more] = rows();
    if (!review || mergeBack?.type !== "menuItem" || !more) throw new Error("Expected three rows");

    commit("v2", ["review", "more"], true);
    expect(press(mergeBack.id)).toEqual([]);
    mergeBack.onPress?.();
    expect(ran).toEqual([]);
    expect(press(review.id)).toEqual(["review v2"]);
    expect(press(more.id)).toEqual(["more v2"]);

    commit("v3", ["more", "merge-back", "review"], false);
    expect(press(mergeBack.id)).toEqual(["merge-back v3"]);
    expect(press(review.id)).toEqual(["review v3"]);
    expect(press(more.id)).toEqual(["more v3"]);
  } finally {
    act(() => {
      root.unmount();
      header.unmount();
    });
    rs.unstubAllGlobals();
  }
});
