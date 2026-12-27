import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeatureReadScope } from "@t3tools/plugin-api/feature-client";
import { NativePageHost } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  decodeNativePluginSelection,
  validateNativeCompatibility,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";
import * as Effect from "effect/Effect";
import { act, createElement, version as reactVersion, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { afterEach, expect, it, rs } from "@rstest/core";

import { threadContextRelease } from "../../../../examples/plugin-thread-context/src/release.ts";
import { createNativeNotesPlugin } from "../../../../scripts/fixtures/native-federation/native.js";
import { createNativePageSession } from "./pageController";
import { createNativeServerReadSession } from "./serverReadSession";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The fixture is Metro source importing React Native primitives; render them through react-dom like the other host page tests.
rs.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Pressable: (props: { children?: ReactNode; disabled: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  useColorScheme: () => "light",
}));

const selectionScript = NodeModule.createRequire(import.meta.url).resolve(
  "../../../../scripts/fixtures/native-federation/selection.mjs",
);
const environmentId = EnvironmentId.make("env-native-fixture");
const thread = { environmentId, projectId: "project-a", threadId: "thread-a" };
const roots: ReturnType<typeof createRoot>[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

type NativeFixturePlugin = ReturnType<typeof createNativeNotesPlugin>;
const unpairedPlugin = createNativeNotesPlugin(false);
const pairedPlugin = createNativeNotesPlugin(true);
const threadContext = threadContextRelease(
  "https://plugins.example/thread-context/mf-manifest.json",
);

/** The fixture's own selection, admitted by this binary's installed capabilities. */
function selectFixture(nativePlugin: NativeFixturePlugin, ...variant: string[]) {
  const output = NodeChildProcess.execFileSync(process.execPath, [
    selectionScript,
    "https://plugins.example/native-contract/ios/mf-manifest.json",
    "fixture-runtime",
    "ios",
    ...variant,
  ]);
  const selection = decodeNativePluginSelection(JSON.parse(output.toString()));
  const release = selection.plugins[0]!.release;
  validateNativeCompatibility(release, {
    ...release,
    reactVersion,
    platform: "ios",
    capabilities: NATIVE_PLUGIN_CAPABILITIES,
  });
  const runtime = { react: createElement, reactNative: View, effect: Effect.succeed };
  const registry = createNativePluginRegistry(selection, runtime);
  registry.register(release, { nativePlugin });
  const entry = registry.getSnapshot().find((page) => page.declaration.localId === "notes")!;
  return { nativePlugin, registry, entry };
}

/** The server catalog entry for the Thread Context example's Node release, as the host projects it. */
function threadContextServer() {
  const session = {} as RpcSession;
  const config = {
    environment: { environmentId },
    featurePlugins: [
      {
        pluginId: threadContext.pluginId,
        releaseId: threadContext.releaseId,
        hostApiVersion: threadContext.hostApiVersion,
        generation: "generation-a",
        available: true,
        operations: threadContext.operations,
      },
    ],
  } as unknown as ServerConfig;
  const scopes: FeatureReadScope[] = [];
  let connected = true;
  const bind = rs.fn(
    (
      scope: Parameters<typeof createNativeServerReadSession>[0],
      release: Parameters<typeof createNativeServerReadSession>[1],
      isCurrent: () => boolean,
    ) =>
      createNativeServerReadSession(scope, release, isCurrent, {
        snapshot: () => ({ session: connected ? session : null, config, canRead: true }),
        subscribe: () => () => {},
        invoke: async (_identity, _operation, _input, binding) => {
          if (!("projectId" in binding.scope)) throw new Error("Expected a project.");
          scopes.push(binding.scope);
          const projectTitle = binding.scope.projectId === thread.projectId ? "Acme" : "Other";
          return { ok: true, value: { projectTitle, threadTitle: "Triage" } as never };
        },
      }),
  );
  return { bind, scopes, disconnect: () => (connected = false) };
}

const readButtonTitle = "Read server thread context";

function open(
  fixture: ReturnType<typeof selectFixture>,
  target: Omit<NativePageTarget, "pluginId" | "pageId">,
  bind?: ReturnType<typeof threadContextServer>["bind"],
) {
  const session = createNativePageSession({
    entry: fixture.entry,
    target: { pluginId: fixture.nativePlugin.pluginId, pageId: "notes", ...target },
    registry: fixture.registry,
    ...(bind && { bindServerRead: bind }),
    services: { container: () => undefined, subscribeClose: () => () => {} },
    isCurrent: () => true,
    open: () => false,
    back: () => {},
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  const Page = fixture.entry.page!.Component;
  act(() =>
    root.render(
      <NativePageHost controller={session.controller}>
        <Page parameters={session.parameters} />
      </NativePageHost>,
    ),
  );
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === readButtonTitle,
  );
  return { session, container, button };
}

it("offers no server read in the default build", () => {
  const server = threadContextServer();
  const page = open(selectFixture(unpairedPlugin), thread, server.bind);
  expect(page.container.textContent).toContain("Open note sheet");
  expect(page.button).toBeUndefined();
  expect(server.bind).not.toHaveBeenCalled();
});

it("reads the paired Thread Context release with the thread page's scope", async () => {
  const server = threadContextServer();
  const page = open(selectFixture(pairedPlugin, "--server-read"), thread, server.bind);
  await act(async () => page.button!.click());
  expect(page.container.textContent).toContain("Acme / Triage");
  expect(server.scopes).toEqual([thread]);
  page.session.dispose();
  await act(async () => page.button!.click());
  expect(server.scopes).toHaveLength(1);
});

it("reads each thread's own project, then replaces the result once disconnected", async () => {
  const server = threadContextServer();
  const fixture = selectFixture(pairedPlugin, "--server-read");
  const other = { environmentId, projectId: "project-b", threadId: "thread-b" };
  const first = open(fixture, thread, server.bind);
  const second = open(fixture, other, server.bind);
  await act(async () => first.button!.click());
  await act(async () => second.button!.click());
  expect(first.container.textContent).toContain("Acme / Triage");
  expect(second.container.textContent).toContain("Other / Triage");
  server.disconnect();
  await act(async () => second.button!.click());
  expect(second.container.textContent).toContain("Server read: unavailable");
  expect(second.container.textContent).not.toContain("Other / Triage");
  expect(server.scopes).toEqual([thread, other]);
});

it("refuses the paired read from a Settings or project page without a thread", async () => {
  const server = threadContextServer();
  for (const target of [{ environmentId }, { environmentId, projectId: thread.projectId }]) {
    const page = open(selectFixture(pairedPlugin, "--server-read"), target, server.bind);
    expect(page.button!.disabled).toBe(true);
    await expect(
      page.session.controller.readServer(threadContext.operations[0] as never, {}),
    ).resolves.toMatchObject({
      ok: false,
      code: "invalid-scope",
    });
  }
  expect(server.scopes).toEqual([]);
});
