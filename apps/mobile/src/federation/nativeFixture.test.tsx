import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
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
import { afterEach, expect, it, vi } from "vite-plus/test";

import { nativePlugin } from "../../../../scripts/fixtures/native-federation/native.js";
import { createNativePageSession } from "./pageController";
import { createNativeServerReadSession } from "./serverReadSession";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The fixture is Metro source importing React Native primitives; render them through react-dom like the other host page tests.
vi.mock("react-native", () => ({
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

/** The fixture's own selection, admitted by this binary's installed capabilities. */
function selectFixture(...variant: string[]) {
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
  return { registry, entry };
}

/** Pairs the page with a Node release of the same identity that answers its project read. */
function pairedServer() {
  const session = {} as RpcSession;
  const config = {
    environment: { environmentId },
    featurePlugins: [
      {
        pluginId: nativePlugin.pluginId,
        releaseId: nativePlugin.releaseId,
        hostApiVersion: nativePlugin.hostApiVersion,
        generation: "generation-a",
        available: true,
        operations: [{ localId: "project-note", version: "1", scope: "project", access: "read" }],
      },
    ],
  } as unknown as ServerConfig;
  const scopes: FeatureReadScope[] = [];
  const bind = vi.fn(
    (
      scope: Parameters<typeof createNativeServerReadSession>[0],
      release: Parameters<typeof createNativeServerReadSession>[1],
      isCurrent: () => boolean,
    ) =>
      createNativeServerReadSession(scope, release, isCurrent, {
        snapshot: () => ({ session, config, canRead: true }),
        subscribe: () => () => {},
        invoke: async (_identity, _operation, _input, binding) => {
          scopes.push(binding.scope);
          return { ok: true, value: "Ship the project index" as never };
        },
      }),
  );
  return { bind, scopes };
}

function open(
  fixture: ReturnType<typeof selectFixture>,
  target: Omit<NativePageTarget, "pluginId" | "pageId">,
  bind?: ReturnType<typeof pairedServer>["bind"],
) {
  const session = createNativePageSession({
    entry: fixture.entry,
    target: { pluginId: nativePlugin.pluginId, pageId: "notes", ...target },
    registry: fixture.registry,
    ...(bind && { bindServerRead: bind }),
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
    (candidate) => candidate.textContent === "Read project note",
  )!;
  return { session, container, button };
}

it("reads its project note through the paired release, narrowed from a thread page", async () => {
  const server = pairedServer();
  const page = open(selectFixture("--server-read"), thread, server.bind);
  await act(async () => page.button.click());
  expect(page.container.textContent).toContain("Ship the project index");
  expect(server.scopes).toEqual([{ type: "project", environmentId, projectId: thread.projectId }]);
  page.session.dispose();
  await act(async () => page.button.click());
  expect(server.scopes).toHaveLength(1);
});

it("refuses the read without server.read.v1 and from a Settings page with no project", async () => {
  const server = pairedServer();
  const ungranted = open(selectFixture(), thread, server.bind);
  await act(async () => ungranted.button.click());
  expect(ungranted.container.textContent).toContain("Project read: unavailable");
  expect(server.bind).not.toHaveBeenCalled();

  const settings = open(selectFixture("--server-read"), { environmentId }, server.bind);
  expect(settings.button.disabled).toBe(true);
  await expect(
    settings.session.controller.readServer(
      { localId: "project-note", version: "1", scope: "project", access: "read" } as never,
      {},
    ),
  ).resolves.toMatchObject({ ok: false, code: "invalid-scope" });
  expect(server.scopes).toEqual([]);
});
