// oxlint-disable t3code/no-mock-soup-in-tests -- Storage and Expo Linking need the native runtime; the real restoration module runs against failures of both.
import type { NavigationState } from "@react-navigation/native";
import { nativePageRouteParams } from "@t3tools/plugin-api/native-release";
import { afterEach, expect, it, rs } from "@rstest/core";

rs.mock("expo-linking", () => ({ createURL: () => "t3code://" }));
rs.mock("../persistence/imperative", () => ({
  loadPreferences: rs.fn(),
  savePreferencesPatch: rs.fn(),
}));

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { launchNativePluginPage, recordNativePluginPage } from "./restoration";

const target = {
  pluginId: "example/native",
  pageId: "notes",
  environmentId: "env-a",
  projectId: "project-a",
  threadId: "thread-a",
  parameters: { note: "restored note" },
};
const pageState: NavigationState = {
  stale: false,
  type: "stack",
  key: "root",
  index: 0,
  routeNames: ["NativePluginPage"],
  routes: [{ key: "page", name: "NativePluginPage", params: nativePageRouteParams(target) }],
};

afterEach(() => {
  rs.unstubAllEnvs();
});

it("saves the page again after a failed write and still launches when storage cannot be read", async () => {
  rs.stubEnv("EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS", "selected");
  const failedSave = Promise.reject(new Error("storage unavailable"));
  rs.mocked(savePreferencesPatch).mockReturnValueOnce(failedSave).mockResolvedValue({});
  recordNativePluginPage(pageState);
  await expect(failedSave).rejects.toThrow("storage unavailable");
  recordNativePluginPage(pageState);
  recordNativePluginPage(pageState);
  expect(rs.mocked(savePreferencesPatch).mock.calls).toEqual([
    [{ nativePluginPage: target }],
    [{ nativePluginPage: target }],
  ]);

  rs.mocked(loadPreferences).mockRejectedValueOnce(new Error("storage unavailable"));
  expect(await launchNativePluginPage()).toBeNull();
  rs.mocked(loadPreferences).mockResolvedValueOnce({ nativePluginPage: target });
  expect(await launchNativePluginPage()).toMatch(
    /^t3code:\/\/extensions\/example%2Fnative\/notes\?/,
  );
});
