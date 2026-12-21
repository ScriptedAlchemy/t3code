import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { act, render } from "../../test/render";
import { ComposerExtensionSurface } from "../components/chat/ComposerExtensionSurface";
import { connectionAtomRuntime } from "../connection/runtime";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { HostFeatureClientProvider } from "./featureClient";
import { installUiComposition } from "./uiComposition";
import { createWebServiceContainer } from "./webServices";

const label = defineFeatureService({
  id: "example/label",
  version: "1",
  scope: "thread",
  target: "web",
  input: Schema.String,
  output: Schema.String,
  error: Schema.Never,
});
const token = { id: label.id, version: label.version, scope: label.scope, target: label.target };
const provider: UiPluginRelease = {
  format: 1,
  pluginId: "example/label-provider",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [],
  artifacts: { web: { entry: "/federation/provider/mf-manifest.json", expose: "./ui" } },
  providedServices: [{ localId: "label", token }],
};
const consumer: UiPluginRelease = {
  format: 1,
  pluginId: "example/label-consumer",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  artifacts: { web: { entry: "/federation/consumer/mf-manifest.json", expose: "./ui" } },
  requiredServices: [{ localId: "label", token, providers: [provider.pluginId] }],
};

/** Installs the planned pair. `acquired` may hold the provider mid-acquisition. */
async function compose(acquired: Effect.Effect<void> = Effect.void) {
  const events: string[] = [];
  const disposed = Promise.withResolvers<void>();
  let instances = 0;
  const implementation = implementFeatureService({
    localId: "label",
    definition: label,
    acquire: Effect.gen(function* () {
      const instance = ++instances;
      events.push(`acquire:${instance}`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push(`dispose:${instance}`);
          disposed.resolve();
        }),
      );
      yield* acquired;
      return (text: string) =>
        Effect.sync(() => {
          events.push(`call:${instance}`);
          return `${text}:${instance}`;
        });
    }),
  });
  const plan = planFeatureDependencies(
    [provider, consumer],
    new Set([provider.pluginId, consumer.pluginId]),
    "web",
  );
  const services = (pluginId: string) =>
    plan.plugins.find((entry) => entry.pluginId === pluginId)!.services;
  const selection = {
    format: 1 as const,
    plugins: [provider, consumer].map((release) => ({ enabled: true, release })),
  };
  const dispose = installUiComposition(
    createComposerUiRegistry(selection),
    createWebServiceContainer([
      {
        pluginId: provider.pluginId,
        releaseId: provider.releaseId,
        services: services(provider.pluginId),
        implementations: [implementation],
      },
      {
        pluginId: consumer.pluginId,
        releaseId: consumer.releaseId,
        services: services(consumer.pluginId),
        implementations: [],
      },
    ]),
  );
  return { events, disposed: disposed.promise, dispose };
}

const environmentId = EnvironmentId.make("environment:web-services");
const connection = environmentConnectionAtom(connectionAtomRuntime, environmentId);
const setSession = (session: RpcSession | null) =>
  act(() =>
    appAtomRegistry.ensureNode(connection).setInitialValue(
      AsyncResult.success(
        session === null
          ? null
          : [
              {
                phase: "connected",
                desired: true,
                network: "online",
                stage: null,
                attempt: 1,
                generation: 1,
                lastFailure: null,
                retryAt: null,
                refusedRouteIds: [],
              },
              Option.some(session),
            ],
      ),
    ),
  );

/** Renders the production provider for one thread and exposes its current client. */
async function mount() {
  const clients: FeatureClient[] = [];
  function Probe() {
    clients.push(useFeatureClient());
    return null;
  }
  const mounted = appAtomRegistry.mount(connection);
  const screen = await render(
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider
        scope={{ environmentId, projectId: "project:services", threadId: "thread:services" }}
      >
        <Probe />
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  return {
    client: () => clients.at(-1)!,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      mounted();
      appAtomRegistry.ensureNode(connection).setInitialValue(AsyncResult.success(null));
    },
  };
}

const call = (client: FeatureClient) => client.service!(consumer.pluginId, "label", label, "probe");

it("releases web services on disconnect and acquires fresh providers for the next session", async () => {
  const { events, disposed, dispose } = await compose();
  using _composition = { [Symbol.dispose]: dispose };
  await using view = await mount();
  await setSession(Object.freeze({}) as RpcSession);
  const first = view.client();
  await expect(call(first)).resolves.toEqual({ ok: true, value: "probe:1" });

  await setSession(null);
  await disposed;
  expect(events).toEqual(["acquire:1", "call:1", "dispose:1"]);
  await expect(call(first)).resolves.toMatchObject({ ok: false });

  await setSession(Object.freeze({}) as RpcSession);
  await expect(call(view.client())).resolves.toEqual({ ok: true, value: "probe:2" });
  await expect(call(first)).resolves.toMatchObject({ ok: false });
  expect(events).toEqual(["acquire:1", "call:1", "dispose:1", "acquire:2", "call:2"]);
});

it("interrupts a pending acquisition when its last view unmounts", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { events, disposed, dispose } = await compose(
    Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.promise(() => gate.promise))),
  );
  using _composition = { [Symbol.dispose]: dispose };
  const view = await mount();
  await setSession(Object.freeze({}) as RpcSession);
  await started.promise;
  await view[Symbol.asyncDispose]();
  // The finalizer runs although the acquisition never returned.
  await disposed;
  expect(events).toEqual(["acquire:1", "dispose:1"]);
  gate.resolve();
  await Promise.resolve();
  expect(events).toEqual(["acquire:1", "dispose:1"]);
});

it.each([
  [
    "en",
    "The example/label-consumer extension is unavailable because no loaded plugin provides a service it needs.",
  ],
  [
    "de",
    "Die Erweiterung example/label-consumer ist nicht verfügbar, weil kein geladenes Plugin einen Dienst bereitstellt, den sie benötigt.",
  ],
])("names a withheld extension while the composer keeps rendering (%s)", async (locale, text) => {
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: consumer }],
  });
  registry.markUnavailable(
    consumer.pluginId,
    new Error("missing-service:label"),
    "missing-service",
  );
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  await using screen = await render(
    <ComposerExtensionSurface
      snapshot={{
        environmentId,
        projectId: "project:services",
        threadId: "thread:services",
        draftKey: "thread:services",
        revision: 0,
        text: "",
        attachmentCount: 0,
        canEdit: true,
        canSubmit: true,
        disabledReason: null,
        isRunning: false,
      }}
      onEdit={() => true}
      onSubmit={() => true}
    >
      <textarea aria-label="Draft" />
    </ComposerExtensionSurface>,
    { router: false, locale },
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent(text);
  await expect.element(screen.getByRole("textbox", { name: "Draft" })).toBeVisible();
});
