import { defineNativePlugin } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import type { NativePageTarget, NativePluginRelease } from "@t3tools/plugin-api/native-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { createNativePageSession } from "./pageController";

const release: NativePluginRelease = {
  format: 1,
  pluginId: "example/native",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios"],
  requiredCapabilities: [],
  pages: [
    { localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] },
    { localId: "note", title: "Note", presentation: "sheet", locations: ["composer"] },
  ],
  artifact: {
    entry: "https://plugins.example/native/mf-manifest.json",
    expose: "./native",
    container: "native_notes",
  },
};
const target: NativePageTarget = {
  pluginId: release.pluginId,
  pageId: "notes",
  environmentId: "env-a",
  projectId: "project-a",
  threadId: "thread-a",
  parameters: { note: "restored note" },
};

function fixture() {
  const identity = { react: {}, reactNative: {}, effect: {} };
  const registry = createNativePluginRegistry(
    { format: 1, plugins: [{ enabled: true, release }] },
    identity,
  );
  registry.register(release, {
    nativePlugin: defineNativePlugin(
      release,
      release.pages.map(({ localId }) => ({
        localId,
        Component: () => null,
        decodeParameters: (parameters) => ({ note: parameters.note ?? "New note" }),
      })),
      identity,
    ),
  });
  const entry = registry.getSnapshot()[0]!;
  let current = true;
  let canInsert = true;
  const composer = {
    get canInsert() {
      return canInsert;
    },
    insert: vi.fn(() => true),
    dispose: vi.fn(),
  };
  const open = vi.fn(() => true);
  const back = vi.fn();
  const input = { entry, target, registry, isCurrent: () => current, composer, open, back };
  return {
    input,
    current: (value: boolean) => {
      current = value;
    },
    writable: (value: boolean) => {
      canInsert = value;
    },
  };
}

describe("native page controllers", () => {
  it("restores validated parameters and preserves its environment/project/thread when opening a sheet", () => {
    const { input } = fixture();
    const session = createNativePageSession(input);
    expect(session.parameters).toEqual({ note: "restored note" });
    expect(session.controller.openPage("note", { note: "Second note" })).toBe(true);
    expect(input.open.mock.calls[0]).toMatchObject([
      { declaration: { presentation: "sheet" } },
      { ...target, pageId: "note", parameters: { note: "Second note" } },
    ]);
    expect(session.controller.openPage("other-plugin/missing")).toBe(false);
    expect(session.controller.openPage("note", { note: "x".repeat(1025) })).toBe(false);
    expect(input.open).toHaveBeenCalledOnce();
    session.controller.back();
    expect(input.back).toHaveBeenCalledOnce();
    session.dispose();
    input.registry.dispose();
  });

  it.each(["page", "selection", "failure"] as const)(
    "revokes retained callbacks after %s disposal",
    (kind) => {
      const host = fixture();
      const session = createNativePageSession(host.input);
      expect(session.controller.insertComposerToken({ kind: "text", text: "First" })).toBe(true);
      if (kind === "page") session.dispose();
      if (kind === "selection") host.current(false);
      if (kind === "failure") host.input.registry.markUnavailable(release.pluginId);
      expect(session.controller.canInsertComposerToken).toBe(false);
      expect(session.controller.insertComposerToken({ kind: "text", text: "Stale" })).toBe(false);
      expect(session.controller.openPage("note")).toBe(false);
      session.controller.back();
      expect(host.input.back).not.toHaveBeenCalled();
      expect(host.input.composer.insert).toHaveBeenCalledOnce();
      session.dispose();
      host.input.registry.dispose();
    },
  );

  it("observes the host draft's current insertion capability", () => {
    const host = fixture();
    const session = createNativePageSession(host.input);
    expect(session.controller.canInsertComposerToken).toBe(true);
    host.writable(false);
    expect(session.controller.canInsertComposerToken).toBe(false);
    expect(session.controller.insertComposerToken({ kind: "text", text: "Stale draft" })).toBe(
      false,
    );
    session.dispose();
    host.input.registry.dispose();
  });

  it("rejects a route captured for another plugin or page before mounting its controller", () => {
    const { input } = fixture();
    for (const other of [
      { ...target, pluginId: "other/plugin" },
      { ...target, pageId: "note" },
    ])
      expect(() => createNativePageSession({ ...input, target: other })).toThrow(
        /no longer available/,
      );
    input.registry.dispose();
  });
});
