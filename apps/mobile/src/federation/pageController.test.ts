import { defineNativePlugin } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  NATIVE_SERVER_READ_CAPABILITY,
  type NativePageTarget,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import * as Schema from "effect/Schema";
import { describe, expect, it, rs } from "@rstest/core";

import { createNativePageSession } from "./pageController";

const nativeRelease: NativePluginRelease = {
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
  pluginId: nativeRelease.pluginId,
  pageId: "notes",
  environmentId: "env-a",
  projectId: "project-a",
  threadId: "thread-a",
  parameters: { note: "restored note" },
};

function fixture(release: NativePluginRelease = nativeRelease) {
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
        decodeParameters(parameters) {
          if (localId === "note" && parameters.note === "") throw new Error("Empty note");
          return { note: parameters.note ?? "New note" };
        },
      })),
      identity,
    ),
  });
  const entry = registry.getSnapshot()[0]!;
  let current = true;
  const composer = {
    canInsert: true,
    insert: rs.fn(() => true),
    dispose: rs.fn(),
  };
  const open = rs.fn(() => true);
  const back = rs.fn();
  const closing = new Set<() => void>();
  const input = {
    entry,
    target,
    registry,
    services: {
      container: () => undefined,
      subscribeClose: (listener: () => void) => {
        closing.add(listener);
        return () => closing.delete(listener);
      },
    },
    isCurrent: () => current,
    composer,
    open,
    back,
  };
  return {
    input,
    closing,
    current: (value: boolean) => {
      current = value;
    },
  };
}

describe("native page controllers", () => {
  it("keeps the release and retained sibling controller usable after route-local decoder failure", () => {
    const { input } = fixture();
    const notes = createNativePageSession(input);
    const entry = input.registry.getSnapshot().find((page) => page.declaration.localId === "note")!;
    const target = { ...input.target, pageId: "note" };
    expect(() =>
      createNativePageSession({ ...input, entry, target: { ...target, parameters: { note: "" } } }),
    ).toThrow("Empty note");
    expect(input.registry.getSnapshot().map(({ status }) => status)).toEqual([
      "available",
      "available",
    ]);
    expect(notes.controller.openPage("note", { note: "Recovered" })).toBe(true);
    const recovered = createNativePageSession({ ...input, entry, target });
    expect(recovered.controller.insertComposerToken({ kind: "text", text: "Recovered" })).toBe(
      true,
    );
    recovered.dispose();
    notes.dispose();
    input.registry.dispose();
  });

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

  it.each(["page", "removal", "selection", "failure"] as const)(
    "revokes retained callbacks after %s disposal",
    (kind) => {
      const host = fixture();
      const noteEntry = host.input.registry
        .getSnapshot()
        .find((candidate) => candidate.declaration.localId === "note")!;
      const session = createNativePageSession({
        ...host.input,
        entry: noteEntry,
        target: { ...target, pageId: "note" },
      });
      expect(session.controller.insertComposerToken({ kind: "text", text: "First" })).toBe(true);
      if (kind === "removal") for (const close of host.closing) close();
      if (kind === "page") session.dispose();
      if (kind === "selection") host.current(false);
      if (kind === "failure") host.input.registry.markUnavailable(nativeRelease.pluginId);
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

  it("never exposes an undeclared bridge and revokes it immediately when the native release disappears", async () => {
    const bindServerRead = rs.fn(() => ({
      read: async () => ({ ok: false, code: "unavailable", retryable: true }) as const,
      dispose: rs.fn(),
    }));
    const operation = defineFeatureOperation({
      localId: "read",
      version: "1",
      scope: "thread",
      access: "read",
      input: Schema.Struct({}),
      output: Schema.String,
      error: Schema.Never,
    });
    const plain = fixture();
    const plainPage = createNativePageSession({ ...plain.input, bindServerRead });
    expect(await plainPage.controller.readServer(operation, {})).toMatchObject({
      code: "unavailable",
    });
    expect(bindServerRead).not.toHaveBeenCalled();
    plainPage.dispose();
    plain.input.registry.dispose();

    const bridge = fixture({
      ...nativeRelease,
      requiredCapabilities: [NATIVE_SERVER_READ_CAPABILITY],
    });
    const bridgePage = createNativePageSession({ ...bridge.input, bindServerRead });
    const { dispose } = bindServerRead.mock.results[0]!.value!;
    bridge.input.registry.markUnavailable(nativeRelease.pluginId);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await bridgePage.controller.readServer(operation, {})).toMatchObject({
      code: "cancelled",
    });
    bridgePage.dispose();
    bridge.input.registry.dispose();
  });

  it("never grants a draft lease to a settings-only page, even from a thread-scoped route", () => {
    const { input } = fixture();
    const session = createNativePageSession(input);
    expect(session.controller.canInsertComposerToken).toBe(false);
    expect(session.controller.insertComposerToken({ kind: "text", text: "Forged" })).toBe(false);
    expect(input.composer.insert).not.toHaveBeenCalled();
    session.dispose();
    expect(input.composer.dispose).toHaveBeenCalledOnce();
    input.registry.dispose();
  });

  it("runs a composer page without a composer inserter when none was created", () => {
    const { input } = fixture();
    const noteEntry = input.registry
      .getSnapshot()
      .find((candidate) => candidate.declaration.localId === "note")!;
    const session = createNativePageSession({
      ...input,
      entry: noteEntry,
      target: { ...target, pageId: "note" },
      composer: undefined,
    });
    expect(session.controller.canInsertComposerToken).toBe(false);
    expect(session.controller.insertComposerToken({ kind: "text", text: "First" })).toBe(false);
    session.dispose();
    input.registry.dispose();
  });

  it("keeps draft access for a composer page opened with a thread scope", () => {
    const { input } = fixture();
    const noteEntry = input.registry
      .getSnapshot()
      .find((candidate) => candidate.declaration.localId === "note")!;
    const session = createNativePageSession({
      ...input,
      entry: noteEntry,
      target: { ...target, pageId: "note" },
    });
    expect(session.controller.canInsertComposerToken).toBe(true);
    input.composer.canInsert = false;
    expect(session.controller.canInsertComposerToken).toBe(false);
    expect(session.controller.insertComposerToken({ kind: "text", text: "Blocked" })).toBe(false);
    input.composer.canInsert = true;
    expect(session.controller.insertComposerToken({ kind: "text", text: "First" })).toBe(true);
    expect(input.composer.insert).toHaveBeenCalledOnce();
    session.dispose();
    input.registry.dispose();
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
