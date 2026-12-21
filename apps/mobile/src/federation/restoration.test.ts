import type { NavigationState } from "@react-navigation/native";
import { nativePageRouteParams, type NativePageTarget } from "@t3tools/plugin-api/native-release";
import { expect, it } from "vite-plus/test";

import { createNativePageRestoration } from "./nativePageRestoration";

function navigation(name: string, params?: object): NavigationState {
  return {
    stale: false,
    type: "stack",
    key: "root",
    index: 0,
    routeNames: [name],
    routes: [{ key: "page", name, params }],
  };
}

it("keeps the scoped page behind sheets and across launches without a native selection", async () => {
  const target: NativePageTarget = {
    pluginId: "example/native",
    pageId: "notes",
    environmentId: "env-a",
    projectId: "project-a",
    threadId: "thread-a",
    parameters: { note: "restored note" },
  };
  const writes: Array<NativePageTarget | null> = [];
  let selected = true;
  const dependencies = {
    hasSelection: () => selected,
    load: async () => writes.at(-1),
    save: async (target: NativePageTarget | null) => {
      writes.push(target);
    },
    link: (path: string) => `t3code://${path.slice(1)}`,
  };
  const initial = createNativePageRestoration(dependencies);
  initial.recordNativePluginPage(navigation("NativePluginPage", nativePageRouteParams(target)));
  initial.recordNativePluginPage(
    navigation("NativePluginSheet", nativePageRouteParams({ ...target, pageId: "note" })),
  );
  initial.recordNativePluginPage(
    navigation("NativePluginPage", {
      ...nativePageRouteParams(target),
      parameters: "invalid-json",
    }),
  );
  initial.recordNativePluginPage(navigation("NativePluginPage", nativePageRouteParams(target)));
  expect(writes).toEqual([target]);

  const cold = createNativePageRestoration(dependencies);
  selected = false;
  cold.recordNativePluginPage(navigation("Home"));
  expect(await cold.launchNativePluginPage()).toBeNull();
  expect(writes).toEqual([target]);
  selected = true;
  const restored = new URL((await cold.launchNativePluginPage())!);
  expect(restored.href).toMatch(/^t3code:\/\/extensions\/example%2Fnative\/notes\?/);
  expect(Object.fromEntries(restored.searchParams)).toEqual({
    environmentId: "env-a",
    projectId: "project-a",
    threadId: "thread-a",
    parameters: JSON.stringify(target.parameters),
  });
  cold.recordNativePluginPage(navigation("Settings"));
  expect(writes).toEqual([target, null]);
  expect(await cold.launchNativePluginPage()).toBeNull();
});
