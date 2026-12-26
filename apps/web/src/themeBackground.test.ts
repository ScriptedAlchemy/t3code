import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, rs } from "@rstest/core";

const query = rs.hoisted(() => rs.fn());
rs.mock(
  import("@t3tools/client-runtime/state/runtime"),
  () =>
    ({
      executeAtomQuery: query,
    }) as never,
);
rs.mock(import("./state/primaryEnvironment"), () => {
  const { Atom } = effectReactivity;
  return { localEnvironmentIdAtom: Atom.make(EnvironmentId.make("host")) } as never;
});
rs.mock(import("./state/server"), () => {
  const { Atom } = effectReactivity;
  return {
    themeServerEnvironmentThemesAtom: Atom.make([{ id: "nightfall", background: "revision-1" }]),
  } as never;
});
rs.mock(import("./state/session"), () => {
  const { Atom } = effectReactivity;
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family(() =>
        Atom.make({ _tag: "Some", value: { httpBaseUrl: "https://example.com/" } }),
      ),
    },
  } as never;
});
rs.mock(
  import("./state/assets"),
  () =>
    ({
      assetEnvironment: { createUrl: rs.fn() },
    }) as never,
);

import { applyThemeBackground, startThemeBackground } from "./themeBackground";
import { invalidateCustomThemes } from "./themePalette";
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };

const BACKGROUND = "--theme-background-image";
const image = new Blob(["image"], { type: "image/png" });
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const loaded = async () => ({ ok: true, blob: async () => image });

function setup(storage: Record<string, string> = {}) {
  rs.useFakeTimers();
  const properties = new Map<string, string>();
  const browser = Object.assign(new EventTarget(), {
    localStorage: { getItem: (key: string) => storage[key] ?? null },
  });
  rs.stubGlobal("window", browser);
  invalidateCustomThemes();
  rs.stubGlobal("document", {
    documentElement: {
      dataset: { themeId: "nightfall" },
      classList: { toggle: () => false },
      style: {
        setProperty: (name: string, value: string) => properties.set(name, value),
        removeProperty: (name: string) => properties.delete(name),
      },
    },
  });
  query.mockResolvedValue({ _tag: "Success", value: { relativeUrl: "/background.png" } });
  const fetchBackground = rs.fn<() => Promise<unknown>>(offline);
  rs.stubGlobal("fetch", fetchBackground);
  const stop = startThemeBackground();
  return {
    properties,
    browser,
    fetchBackground,
    stop,
    [Symbol.dispose]() {
      stop();
      applyThemeBackground(undefined);
      rs.unstubAllGlobals();
      invalidateCustomThemes();
      rs.useRealTimers();
    },
  };
}

describe("theme backgrounds", () => {
  it("retries a failed download after 1, 2, 4 and 8 seconds", async () => {
    using t = setup();
    t.fetchBackground
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(offline)
      .mockImplementationOnce(offline)
      .mockImplementationOnce(offline)
      .mockImplementation(loaded);

    applyThemeBackground("nightfall");
    await rs.advanceTimersByTimeAsync(0);
    for (const [delay, attempts] of [
      [1_000, 1],
      [2_000, 2],
      [4_000, 3],
      [8_000, 4],
    ] as const) {
      await rs.advanceTimersByTimeAsync(delay - 1);
      expect(t.fetchBackground).toHaveBeenCalledTimes(attempts);
      expect(t.properties.has(BACKGROUND)).toBe(false);
      await rs.advanceTimersByTimeAsync(1);
    }
    expect(t.fetchBackground).toHaveBeenCalledTimes(5);
    expect(t.properties.get(BACKGROUND)).toMatch(/^url\("blob:/);
  });
});
