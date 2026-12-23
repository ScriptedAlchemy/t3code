import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import {
  BrowserExtensionSurface,
  createBrowserController,
  type BrowserActionButtonProps,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { BrowserUiPluginRelease } from "@t3tools/plugin-api/ui-release";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { StrictMode } from "react";
import { expect, it, rs } from "@rstest/core";

import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { HostFeatureClientProvider } from "./featureClient";
import * as actualPackagesClientRuntimeSrcConnectionDriver from "../../../../packages/client-runtime/src/connection/driver.ts" with {
  rstest: "importActual",
};
import * as testFakeEnvironment from "../../test/fakeEnvironment" with { rstest: "importActual" };
import * as effectLayer from "effect/Layer" with { rstest: "importActual" };
import { accessibleName } from "../../test/browserActions";
import { within } from "@testing-library/dom";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the socket is the only fake layer; a retained client needs a connected session to reach the server.
rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    actualPackagesClientRuntimeSrcConnectionDriver,
    testFakeEnvironment,
    effectLayer,
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const read = defineFeatureOperation({
  localId: "read",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});

function browserRelease(pluginId: string): BrowserUiPluginRelease {
  return {
    format: 1,
    pluginId,
    releaseId: "v1",
    hostApiVersion: "1",
    reactVersion: "19.3.0",
    contributions: [{ localId: "probe", kind: "browser.toolbar", order: 0 }],
    artifacts: { web: { entry: "/browser/mf-manifest.json", expose: "./ui" } },
  };
}

function ActionButton(props: BrowserActionButtonProps) {
  return <button type="button" {...props} />;
}

it("revokes a withdrawn browser contribution's retained feature client before React unmounts it", async () => {
  const primary = browserRelease("example/browser-primary");
  const sibling = browserRelease("example/browser-sibling");
  const thread = threadWithHistory("browser-client-lifetime", 1);
  using _environment = installFakeEnvironment([thread], {
    featurePlugins: [primary, sibling].map((release) => ({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      available: true,
      generation: "generation-1",
      operations: [
        { localId: read.localId, version: read.version, scope: "thread", access: "read" },
      ],
    })),
  });
  const pending: Array<{ readonly input: PluginOperationInput; finished: boolean }> = [];
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.callback<PluginOperationResult>(() => {
      const request = { input, finished: false };
      pending.push(request);
      return Effect.sync(() => {
        request.finished = true;
      });
    }),
  );
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [
      { enabled: true, release: primary },
      { enabled: true, release: sibling },
    ],
  });
  const owner = createBrowserController(
    {
      target: {
        environmentId: ENVIRONMENT_ID,
        threadId: thread.id,
        tabId: "tab-a",
        generation: "surface-a",
      },
      renderer: "native",
      displayUrl: "https://example.com/",
      title: "Example",
      loading: false,
      control: "human",
      canNavigate: true,
      canReload: true,
      disabledReason: null,
    },
    {
      navigate: async () => ({ status: "dispatched" }),
      reload: async () => ({ status: "dispatched" }),
    },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  const clients = new Map<string, FeatureClient>();
  const probe = (name: string) =>
    function Probe() {
      const client = useFeatureClient();
      return (
        <button type="button" onClick={() => clients.set(name, client)}>
          {name}
        </button>
      );
    };
  const identity = (release: BrowserUiPluginRelease) => ({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
  });
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id };
  const call = (client: FeatureClient, release: BrowserUiPluginRelease) =>
    client.invoke(identity(release), read, "query", { scope });
  let fromCleanup: ReturnType<typeof call> | undefined;
  const module = (release: BrowserUiPluginRelease, name: string, withCleanup = false) => ({
    uiPlugin: {
      ...identity(release),
      target: "web",
      ...(withCleanup
        ? {
            activate: (onCleanup: (cleanup: () => void) => void) =>
              onCleanup(() => {
                fromCleanup = call(clients.get(name)!, release);
              }),
          }
        : {}),
      contributions: [{ localId: "probe", kind: "browser.toolbar", Component: probe(name) }],
    },
  });
  const unregister = registry.register(primary, module(primary, "Primary", true));
  registry.register(sibling, module(sibling, "Sibling"));
  await using screen = await render(
    <StrictMode>
      <AppAtomRegistryProvider>
        <BrowserExtensionSurface
          registry={registry}
          controller={owner.controller}
          ActionButton={ActionButton}
          clientScope={scope}
          Provider={HostFeatureClientProvider}
        />
      </AppAtomRegistryProvider>
    </StrictMode>,
    { router: false },
  );
  await screen.getByRole("button", { name: "Primary" }).click();
  await screen.getByRole("button", { name: "Sibling" }).click();
  const retained = clients.get("Primary")!;
  const siblingClient = clients.get("Sibling")!;
  await rs.waitFor(() =>
    expect(retained.availability(identity(primary), read, scope)).toMatchObject({
      available: true,
    }),
  );

  const inFlight = call(retained, primary);
  await rs.waitFor(() => expect(pending).toHaveLength(1));
  unregister();
  // Still the same task: React has not re-rendered the surface yet.
  expect(
    within(screen.container).queryByRole("button", { name: accessibleName("Primary", false) }),
  ).not.toBeNull();
  expect(retained.availability(identity(primary), read, scope)).toEqual({
    available: false,
    code: "unavailable",
  });
  await expect(fromCleanup).resolves.toMatchObject({ code: "cancelled" });
  await expect(inFlight).resolves.toMatchObject({ code: "cancelled" });
  await rs.waitFor(() => expect(pending[0]!.finished).toBe(true));
  expect(pending).toHaveLength(1);
  await expect.element(screen.getByRole("button", { name: "Primary" })).not.toBeAttached();

  // The active sibling keeps its client.
  expect(siblingClient.availability(identity(sibling), read, scope)).toMatchObject({
    available: true,
  });
  void call(siblingClient, sibling);
  await rs.waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1]!.input).toMatchObject({ pluginId: sibling.pluginId, scope });
  expect(pending[1]!.finished).toBe(false);

  // A fresh registration of the same release gets a working client; the retained one stays revoked.
  await act(() => registry.register(primary, module(primary, "Primary again")));
  await screen.getByRole("button", { name: "Primary again" }).click();
  const fresh = clients.get("Primary again")!;
  expect(fresh).not.toBe(retained);
  expect(fresh.availability(identity(primary), read, scope)).toMatchObject({ available: true });
  await expect(call(retained, primary)).resolves.toMatchObject({ code: "cancelled" });
  void call(fresh, primary);
  await rs.waitFor(() => expect(pending).toHaveLength(3));
  expect(pending[2]!.input).toMatchObject({ pluginId: primary.pluginId, scope });
});
