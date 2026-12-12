import type { NavigationState } from "@react-navigation/native";
import { nativePageRouteParams, type NativePageTarget } from "@t3tools/plugin-api/native-release";
import { describe, expect, it } from "vite-plus/test";

import { createNativePageRestoration } from "./restorationCore";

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

function memoryStorage(initial: NativePageTarget | null = null) {
  let stored = initial;
  const saves: Array<NativePageTarget | null> = [];
  let loadFailure: Error | undefined;
  let saveFailure: Error | undefined;
  return {
    saves,
    failLoads: (error: Error) => {
      loadFailure = error;
    },
    failSaves: (error: Error | undefined) => {
      saveFailure = error;
    },
    storage: {
      load: async () => {
        if (loadFailure) throw loadFailure;
        return { nativePluginPage: stored };
      },
      save: async ({ nativePluginPage }: { nativePluginPage: NativePageTarget | null }) => {
        if (saveFailure) throw saveFailure;
        saves.push(nativePluginPage);
        stored = nativePluginPage;
      },
      appUrl: () => "t3code://",
    },
  };
}

const target = {
  pluginId: "example/native",
  pageId: "notes",
  environmentId: "env-a",
  projectId: "project-a",
  threadId: "thread-a",
  parameters: { note: "restored note" },
};

describe("native page restoration", () => {
  it("restores scoped pages, keeps the page behind transient sheets, and clears when leaving", async () => {
    const memory = memoryStorage();
    const restoration = createNativePageRestoration(memory.storage);
    restoration.record(navigation("NativePluginPage", nativePageRouteParams(target)));
    restoration.record(
      navigation("NativePluginSheet", nativePageRouteParams({ ...target, pageId: "note" })),
    );
    restoration.record(navigation("NativePluginPage", nativePageRouteParams(target)));
    await Promise.resolve();
    expect(memory.saves).toEqual([target]);
    const url = await restoration.launchUrl();
    expect(url).toMatch(/^t3code:\/\/extensions\/example%2Fnative\/notes\?/);
    expect(new URL(url!).searchParams.get("threadId")).toBe("thread-a");
    expect(JSON.parse(new URL(url!).searchParams.get("parameters")!)).toEqual({
      note: "restored note",
    });
    restoration.record(navigation("Settings"));
    await Promise.resolve();
    expect(memory.saves).toEqual([target, null]);
    expect(await restoration.launchUrl()).toBeNull();
  });

  it("does not save a page whose route parameters are invalid", async () => {
    const memory = memoryStorage();
    const restoration = createNativePageRestoration(memory.storage);
    restoration.record(
      navigation("NativePluginPage", {
        ...nativePageRouteParams(target),
        parameters: "invalid-json",
      }),
    );
    await Promise.resolve();
    expect(memory.saves).toEqual([]);
  });

  it("retries recording after a failed save", async () => {
    const memory = memoryStorage();
    const restoration = createNativePageRestoration(memory.storage);
    const page = navigation("NativePluginPage", nativePageRouteParams(target));
    memory.failSaves(new Error("storage unavailable"));
    restoration.record(page);
    await Promise.resolve();
    memory.failSaves(undefined);
    restoration.record(page);
    await Promise.resolve();
    expect(memory.saves).toEqual([target]);
  });

  it("starts without a page when stored preferences cannot be read", async () => {
    const memory = memoryStorage(target);
    memory.failLoads(new Error("storage unavailable"));
    expect(await createNativePageRestoration(memory.storage).launchUrl()).toBeNull();
  });
});
