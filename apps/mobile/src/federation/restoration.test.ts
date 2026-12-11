import type { NavigationState } from "@react-navigation/native";
import { nativePageRouteParams } from "@t3tools/plugin-api/native-release";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-linking", () => ({ createURL: () => "t3code://" }));
vi.mock("../persistence/imperative", () => ({
  loadPreferences: vi.fn(),
  savePreferencesPatch: vi.fn(async () => undefined),
}));

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { launchNativePluginPage, recordNativePluginPage } from "./restoration";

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

describe("native page restoration", () => {
  it("restores scoped pages, keeps the page behind transient sheets, and clears when leaving", async () => {
    const target = {
      pluginId: "example/native",
      pageId: "notes",
      environmentId: "env-a",
      projectId: "project-a",
      threadId: "thread-a",
      parameters: { note: "restored note" },
    };
    vi.mocked(savePreferencesPatch).mockClear();
    recordNativePluginPage(navigation("NativePluginPage", nativePageRouteParams(target)));
    recordNativePluginPage(
      navigation("NativePluginSheet", nativePageRouteParams({ ...target, pageId: "note" })),
    );
    recordNativePluginPage(navigation("NativePluginPage", nativePageRouteParams(target)));
    expect(savePreferencesPatch).toHaveBeenCalledExactlyOnceWith({ nativePluginPage: target });
    vi.mocked(loadPreferences).mockResolvedValue({ nativePluginPage: target });
    const url = await launchNativePluginPage();
    expect(url).toMatch(/^t3code:\/\/extensions\/example%2Fnative\/notes\?/);
    expect(new URL(url!).searchParams.get("threadId")).toBe("thread-a");
    expect(JSON.parse(new URL(url!).searchParams.get("parameters")!)).toEqual({
      note: "restored note",
    });
    recordNativePluginPage(navigation("Settings"));
    expect(savePreferencesPatch).toHaveBeenLastCalledWith({ nativePluginPage: null });
    recordNativePluginPage(
      navigation("NativePluginPage", {
        ...nativePageRouteParams(target),
        parameters: "invalid-json",
      }),
    );
    expect(savePreferencesPatch).toHaveBeenCalledTimes(2);
    vi.mocked(loadPreferences).mockRejectedValue(new Error("storage unavailable"));
    expect(await launchNativePluginPage()).toBeNull();
  });
});
