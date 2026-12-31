import * as NodeModule from "node:module";
import { describe, expect, it, rs } from "@rstest/core";

import type { NavigationState } from "@react-navigation/native";
import {
  navigationPagePath,
  navigationPageTarget,
} from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import { decodeNativePageRouteParams, nativePagePath } from "@t3tools/plugin-api/native-release";
import {
  consumeInitialAppURL,
  FILE_PATH_LINK_PARAM,
  PLUGIN_PAGE_LINK,
  PLUGIN_SHEET_LINK,
  findLinkedRoute,
  findStackRoute,
  restoreDraftLinkState,
  shouldHandleAppLink,
  takeCachedAndroidNotificationPath,
  updateLinkedRoute,
} from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each(["t3code://"])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });

  it.each(["t3code://threads/env-1/thread-1", "t3code://pair?pairingUrl=x"])(
    "handles path-bearing URL %s",
    (url) => {
      expect(shouldHandleAppLink(url, true)).toBe(true);
    },
  );
});

describe("consumeInitialAppURL", () => {
  it("clears a handled Android launch URL once consumed so a later reload does not reopen it", async () => {
    let activityUrl: string | null = "t3code://threads/env-1/settled-thread";
    const clearInitialURL = rs.fn();
    const consumeNativeLaunchIntent = rs.fn(async () => {
      if (activityUrl === null) return false;
      activityUrl = null;
      return true;
    });
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => activityUrl,
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      });

    await expect(read()).resolves.toBe("t3code://threads/env-1/settled-thread");
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);

    await expect(read()).resolves.toBeNull();
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a handled iOS launch URL after a JS reload", async () => {
    let launchUrl: string | null = "t3code://threads/env-1/launch-thread";
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => launchUrl,
        consumeNativeLaunchIntent: async () => {
          launchUrl = null;
          return true;
        },
        cloudConfigured: true,
        isAndroid: false,
      });

    await expect(read()).resolves.toBe("t3code://threads/env-1/launch-thread");
    await expect(read()).resolves.toBeNull();
  });

  it("drops an iOS launch URL that an earlier JS instance consumed", async () => {
    const url = "t3code://threads/env-1/launch-thread";
    let consumedUrl: string | null = null;
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => url,
        consumeNativeLaunchIntent: (launchUrl) => {
          if (consumedUrl === launchUrl) return false;
          consumedUrl = launchUrl;
          return true;
        },
        cloudConfigured: true,
        isAndroid: false,
      });

    await expect(read()).resolves.toBe(url);
    await expect(read()).resolves.toBeNull();
  });

  it("leaves dev-client and expo-sharing launch URLs untouched", async () => {
    const clearInitialURL = rs.fn();
    const consumeNativeLaunchIntent = rs.fn(async () => true);

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () =>
          "t3code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t3code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "t3code://expo-sharing/anything",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t3code://expo-sharing/anything");

    expect(clearInitialURL).not.toHaveBeenCalled();
    expect(consumeNativeLaunchIntent).not.toHaveBeenCalled();
  });

  it("still returns a valid cold-start link when cleanup hooks throw", async () => {
    const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
    const clearInitialURL = rs.fn(() => {
      throw new Error("clear failed");
    });
    const consumeNativeLaunchIntent = rs.fn(async () => {
      throw new Error("native consume failed");
    });

    try {
      await expect(
        consumeInitialAppURL({
          getInitialURL: async () => "t3code://threads/env-1/thread-1",
          clearInitialURL,
          consumeNativeLaunchIntent,
          cloudConfigured: true,
          isAndroid: true,
        }),
      ).resolves.toBe("t3code://threads/env-1/thread-1");

      expect(clearInitialURL).toHaveBeenCalledTimes(1);
      expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("takeCachedAndroidNotificationPath", () => {
  function cachedLinking(url: string | null) {
    const linking = {
      url,
      getLinkingURL: () => linking.url,
      clearInitialURL: rs.fn(() => {
        linking.url = null;
      }),
    };
    return linking;
  }

  it("opens a notification tap that arrived before navigation was ready, once", () => {
    const linking = cachedLinking("t3code-preview://threads/env-1/thread-1");

    expect(takeCachedAndroidNotificationPath(linking)).toBe("/threads/env-1/thread-1");
    expect(takeCachedAndroidNotificationPath(linking)).toBeUndefined();
    expect(linking.clearInitialURL).toHaveBeenCalledTimes(1);
  });

  it("leaves other cached links and a newer cached tap alone", () => {
    const other = cachedLinking("t3code://pair?pairingUrl=x");
    expect(takeCachedAndroidNotificationPath(other)).toBeUndefined();

    const newer = cachedLinking("t3code://threads/env-1/thread-2");
    expect(
      takeCachedAndroidNotificationPath(newer, "t3code://threads/env-1/thread-1"),
    ).toBeUndefined();
    expect(other.clearInitialURL).not.toHaveBeenCalled();
    expect(newer.clearInitialURL).not.toHaveBeenCalled();
  });
});

describe("file deep links", () => {
  const { getStateFromPath } = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  )("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
  };
  const screens = {
    ThreadFiles: "threads/:environmentId/:threadId/files",
    ThreadFile: `threads/:environmentId/:threadId/files/${FILE_PATH_LINK_PARAM}`,
    NotFound: "*",
  };

  it.each(["packages/expo-development-client.ts"])("opens the file %s", (path) => {
    expect(getStateFromPath(`threads/env-1/thread-1/files/${path}`, { screens })?.routes).toEqual([
      expect.objectContaining({
        name: "ThreadFile",
        params: {
          environmentId: "env-1",
          threadId: "thread-1",
          path: decodeURIComponent(path),
        },
      }),
    ]);
  });
});

describe("plugin page deep links", () => {
  const core = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  )("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
    readonly getPathFromState: typeof import("@react-navigation/native").getPathFromState;
  };
  // The neighbours a plugin link must not be mistaken for, as Stack.tsx declares them.
  const screens = {
    Home: "",
    NativePluginPage: PLUGIN_PAGE_LINK,
    NativePluginSheet: PLUGIN_SHEET_LINK,
    Settings: "settings",
    NotFound: "*",
  };
  const open = (path: string) => core.getStateFromPath(path, { screens })?.routes.at(-1);
  const scope = { environmentId: "env", projectId: "p", threadId: "t" };
  const squad = { pluginId: "tracedecay/workspace", pageId: "squad", ...scope };

  it.each([
    ["encoded", "extensions/tracedecay%2Fworkspace/squad"],
    ["web form", "extensions/tracedecay/workspace/squad"],
  ])("opens the %s plugin ID with its scope", (_form, path) => {
    expect(open(`${path}?environmentId=env&projectId=p&threadId=t`)).toEqual(
      expect.objectContaining({ name: "NativePluginPage", params: squad }),
    );
  });

  it("opens sheets in both forms and keeps a result key for the runtime page", () => {
    for (const path of [
      "extension-sheets/tracedecay%2Fworkspace/squad",
      "extension-sheets/tracedecay/workspace/squad",
    ])
      expect(open(`${path}?environmentId=env`)).toEqual(
        expect.objectContaining({
          name: "NativePluginSheet",
          params: { pluginId: "tracedecay/workspace", pageId: "squad", environmentId: "env" },
        }),
      );
    const linked = open("extensions/a/b/c/page?environmentId=env&projectId=p&resultKey=agent%3A1");
    expect(linked?.params).toEqual({
      pluginId: "a/b/c",
      pageId: "page",
      environmentId: "env",
      projectId: "p",
      resultKey: "agent:1",
    });
    expect(navigationPageTarget(linked?.params as Record<string, unknown>)).toEqual({
      pluginId: "a/b/c",
      pageId: "page",
      scope: { environmentId: "env", projectId: "p" },
      resultKey: "agent:1",
    });
  });

  it("reopens the paths the native and runtime pages write", () => {
    const runtime = navigationPageTarget(squad)!;
    expect(open(navigationPagePath(runtime).slice(1))?.params).toEqual(squad);
    expect(open(nativePagePath(squad, "page").slice(1))?.params).toEqual(squad);
    expect(open(nativePagePath(squad, "sheet").slice(1))).toEqual(
      expect.objectContaining({ name: "NativePluginSheet", params: squad }),
    );
    const state = core.getStateFromPath("extensions/tracedecay/workspace/squad?environmentId=env", {
      screens,
    })!;
    const written = core.getPathFromState(state, { screens });
    expect(open(written.slice(1))?.params).toEqual({
      pluginId: "tracedecay/workspace",
      pageId: "squad",
      environmentId: "env",
    });
    expect(decodeNativePageRouteParams(open(written.slice(1))?.params as never)).toEqual({
      pluginId: "tracedecay/workspace",
      pageId: "squad",
      environmentId: "env",
    });
  });

  it.each([
    "extensions",
    "extensions/squad",
    "extensions/tracedecay%2Fworkspace",
    "extension-sheets/squad",
  ])("does not open a plugin page for %s", (path) => {
    expect(open(path)?.name).not.toMatch(/^NativePlugin/);
  });

  it("names no page when the last segment hides a slash", () => {
    const params = open("extensions/a%2Fb/c%2Fd?environmentId=env")?.params;
    expect(navigationPageTarget(params as Record<string, unknown>)).toBeNull();
    expect(() => decodeNativePageRouteParams(params as never)).toThrow();
  });
});

describe("cloud-only deep links", () => {
  it.each(["t3code://connect-onboarding"])("ignores %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(false);
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each(["t3code://settings"])("still handles %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(true);
  });
});

describe("draft deep links", () => {
  it("opens the old draft URL on the thread screen with its draft identity", () => {
    const draft = { projectId: "project-1", environmentId: "env-1", draftId: "draft-1" };
    expect(
      restoreDraftLinkState(
        { routes: [{ name: "Home" }, { name: "Thread", params: draft }] },
        "/new/draft?draftId=draft-1",
      ),
    ).toEqual({
      index: 1,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft } }],
    });
  });

  it.each([["environment", "NewTaskEnvironment"]])(
    "restores a draft beneath its %s screen",
    (path, name) => {
      const params = { environmentId: "env-1", projectId: "project-1" };
      const target = { name, params };
      expect(
        restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
      ).toEqual({
        index: 2,
        routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
      });
    },
  );

  it.each(["/new/draft"])("drops the checkout a %s link names", (path) => {
    const project = { environmentId: "env-1", projectId: "project-1" };
    const linked = { ...project, branch: "other", worktreePath: "/elsewhere" };
    const name = path === "/new/draft" ? "Thread" : "NewTaskBranch";
    expect(restoreDraftLinkState({ routes: [{ name, params: linked }] }, path)?.routes[0]).toEqual({
      name: "Thread",
      params: { draft: project },
    });
  });

  it("leaves live-thread and project-selection links unchanged", () => {
    const state = { routes: [{ name: "Thread", params: { threadId: "thread-1" } }] };
    expect(restoreDraftLinkState(state, "/threads/env-1/thread-1")).toBe(state);
    expect(restoreDraftLinkState(state, "/new")).toBe(state);
    expect(restoreDraftLinkState(undefined, "/new/draft")).toBeUndefined();
  });
});

describe("nested link routes", () => {
  const settingsLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [
            { name: "Settings" },
            { name: "SettingsEnvironmentNew", params: { pairingUrl: "x", autoConnect: "1" } },
          ],
        },
      },
    ],
  };

  it("rewrites a nested route without touching the rest of the state", () => {
    const next = updateLinkedRoute(settingsLink, ["SettingsEnvironmentNew"], (route) => ({
      ...route,
      params: { pairingUrl: "x" },
    }));
    expect(findLinkedRoute(next, ["SettingsEnvironmentNew"])?.params).toEqual({ pairingUrl: "x" });
    expect(next?.routes[0]).toBe(settingsLink.routes[0]);
    expect(updateLinkedRoute(settingsLink, ["ConnectionsNew"], (route) => route)).toBe(
      settingsLink,
    );
  });
});

describe("findStackRoute", () => {
  const stack = (key: string, routes: NavigationState["routes"]) =>
    ({
      key,
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      stale: false,
      type: "stack",
    }) as NavigationState;

  it("finds a nested screen with the navigator that holds it", () => {
    const root = stack("root", [
      { key: "home", name: "Home" },
      {
        key: "settings",
        name: "Settings",
        state: stack("settings-stack", [{ key: "new-task", name: "NewTaskProject" }]),
      },
    ]);
    expect(findStackRoute(root, "NewTaskProject")).toEqual({
      navigatorKey: "settings-stack",
      routeKey: "new-task",
      focused: true,
    });
  });
});
