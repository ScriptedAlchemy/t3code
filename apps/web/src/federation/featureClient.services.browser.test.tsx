import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { FEATURE_PLUGIN_STARTUP_TIMEOUT_MS } from "@t3tools/contracts/plugins";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useLayoutEffect, type ComponentProps } from "react";
import { expect, it, rs } from "@rstest/core";

import { mountServiceClient, setSession } from "../../test/feature-service-client";
import { act, fakeTimers, render } from "../../test/render";
import { UnavailableExtensionsNotice } from "../components/chat/ComposerExtensionNotice";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { HostFeatureClientProvider } from "./featureClient";
import { installUiComposition } from "./uiComposition";
import { initializeFederatedUiPlugins } from "./uiPlugins";
import { createWebServiceContainer } from "./webServices";
import { within } from "@testing-library/dom";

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
async function compose(acquired: Effect.Effect<void, string> = Effect.void) {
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

const call = (client: FeatureClient) => client.service!(consumer.pluginId, "label", label, "probe");

it("releases web services on disconnect and acquires fresh providers for the next session", async () => {
  const { events, disposed, dispose } = await compose();
  using _composition = { [Symbol.dispose]: dispose };
  await using view = await mountServiceClient();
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

it("limits a localized acquisition failure to its owner and clears it on session replacement", async () => {
  let attempts = 0;
  const { events, dispose } = await compose(
    Effect.suspend(() => (++attempts === 1 ? Effect.fail("private cause") : Effect.void)),
  );
  using _composition = { [Symbol.dispose]: dispose };
  await using view = await mountServiceClient();
  const scope = {
    environmentId: "environment:web-services",
    projectId: "project:services",
    threadId: "thread:services",
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <UnavailableExtensionsNotice scope={scope} />
      <UnavailableExtensionsNotice scope={{ ...scope, threadId: "thread:other" }} />
    </AppAtomRegistryProvider>,
    { locale: "de", router: false },
  );
  const status = screen.getByRole("status");
  await setSession(Object.freeze({}) as RpcSession);
  const failed = view.client();
  await expect(call(failed)).resolves.toMatchObject({ ok: false, code: "unavailable" });
  await expect
    .element(status)
    .toContainText(
      "Die Erweiterung example/label-consumer ist nicht verfügbar, weil ein Plugin, das einen von ihr benötigten Dienst bereitstellt, nicht verfügbar ist.",
    );
  expect(within(screen.container).queryAllByRole("status")).toHaveLength(1);
  await setSession(Object.freeze({}) as RpcSession);
  await expect(call(failed)).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await expect(call(view.client())).resolves.toEqual({ ok: true, value: "probe:2" });
  await expect.element(status).not.toBeAttached();
  expect(events).toEqual(["acquire:1", "dispose:1", "acquire:2", "call:2"]);
});

it("cancels a retired caller before shared acquisition completes for the remaining view", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { events, dispose } = await compose(
    Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.promise(() => gate.promise))),
  );
  using _composition = { [Symbol.dispose]: dispose };
  await using retained = await mountServiceClient();
  await using retired = await mountServiceClient();
  await setSession(Object.freeze({}) as RpcSession);
  await started.promise;
  const first = call(retired.client());
  const second = call(retained.client());
  await retired.unmount();
  await expect(first).resolves.toMatchObject({ ok: false, code: "cancelled" });
  expect(events).toEqual(["acquire:1"]);
  await act(() => gate.resolve());
  await expect(second).resolves.toEqual({ ok: true, value: "probe:1" });
  expect(events).toEqual(["acquire:1", "call:1"]);
});

it("interrupts a pending acquisition when its last view unmounts", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { events, disposed, dispose } = await compose(
    Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.promise(() => gate.promise))),
  );
  using _composition = { [Symbol.dispose]: dispose };
  const view = await mountServiceClient();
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
])("localizes the reason a service dependency withheld an extension (%s)", async (locale, text) => {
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
  await using screen = await render(<UnavailableExtensionsNotice />, { locale });
  await expect.element(screen.getByRole("status")).toContainText(text);
});

it("runs only live validators for a draft and keeps pending input independent", async () => {
  const gate = Promise.withResolvers<void>();
  const events: string[] = [];
  const check = { localId: "policy", kind: "composer.intent.validate" as const };
  const policy = { ...consumer, contributions: [{ ...check, order: 0, required: false }] };
  const other = {
    format: 1,
    releaseId: "v1",
    ...uiHostCompatibility,
    pluginId: "example/independent",
    artifacts: { web: { entry: "/federation/independent/mf-manifest.json", expose: "./ui" } },
    contributions: [{ ...check, order: 1 }],
  };
  const installed = await initializeFederatedUiPlugins(
    {
      format: 1,
      plugins: [provider, policy, other].map((release) => ({ enabled: true, release })),
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        ...(release.pluginId === provider.pluginId
          ? {
              providedServices: [
                implementFeatureService({
                  localId: "label",
                  definition: label,
                  acquire: Effect.promise(() => gate.promise).pipe(
                    Effect.as((text: string) => Effect.succeed(text)),
                  ),
                }),
              ],
            }
          : {
              contributions: [
                {
                  ...check,
                  validate() {
                    events.push(release.pluginId);
                    return release.pluginId === other.pluginId
                      ? { decision: "reject", message: "Independent policy" }
                      : { decision: "allow" };
                  },
                },
              ],
            }),
      },
    }),
  );
  using _composition = { [Symbol.dispose]: installed.dispose };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  await using view = await mountServiceClient();
  const snapshot: ComposerSnapshot = {
    environmentId: "environment:web-services",
    projectId: "project:services",
    threadId: "thread:services",
    draftKey: "test",
    text: "plain",
    revision: 1,
    attachmentCount: 0,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
    interactionMode: "default",
    modelSelection: null,
    availableModels: [],
  };
  const intent: ComposerIntent = { submissionTarget: "provider-turn", snapshot };
  const validate = installed.registry.validate;
  await setSession(Object.freeze({}) as RpcSession);
  expect(validate(intent)).toMatchObject({ decision: "reject", message: "Independent policy" });
  expect(events.splice(0)).toEqual([other.pluginId]);
  await act(() => gate.resolve());
  await expect(call(view.client())).resolves.toEqual({ ok: true, value: "probe" });
  expect(validate({ ...intent, submissionTarget: "pending-user-input" })).toEqual({
    decision: "allow",
  });
  expect(events).toEqual([]);
  expect(validate(intent).decision).toBe("reject");
  expect(events.splice(0)).toEqual([consumer.pluginId, other.pluginId]);
  expect(validate({ ...intent, snapshot: { ...snapshot, threadId: "other" } }).decision).toBe(
    "reject",
  );
  expect(events.splice(0)).toEqual([other.pluginId]);
  await setSession(null);
  expect(validate(intent).decision).toBe("reject");
  expect(events).toEqual([other.pluginId]);
});

it("runs healthy extensions beside a slow one, reports that one, and adds it once it starts", async () => {
  const slow = Promise.withResolvers<void>();
  const events: string[] = [];
  const ui = (pluginId: string) => ({
    format: 1 as const,
    pluginId,
    releaseId: "v1",
    ...uiHostCompatibility,
    artifacts: { web: { entry: `/federation/${pluginId}/mf-manifest.json`, expose: "./ui" } },
  });
  const check = { localId: "policy", kind: "composer.intent.validate" as const };
  const pair = (name: string, order: number) => {
    const own = { ...token, id: `example/${name}` };
    return [
      {
        ...ui(`example/${name}-provider`),
        contributions: [],
        providedServices: [{ localId: "label", token: own }],
      },
      {
        ...ui(`example/${name}`),
        contributions: [
          { localId: "action", kind: "toolbar" as const, order },
          { ...check, order, required: true },
        ],
        requiredServices: [
          { localId: "label", token: own, providers: [`example/${name}-provider`] },
        ],
      },
    ];
  };
  const installed = await initializeFederatedUiPlugins(
    {
      format: 1,
      plugins: [...pair("healthy", 0), ...pair("slow", 1)].map((release) => ({
        enabled: true,
        release,
      })),
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions:
          release.contributions.length === 0
            ? []
            : [
                {
                  localId: "action",
                  kind: "toolbar",
                  Component: () => <span>{release.pluginId}</span>,
                },
                {
                  ...check,
                  validate() {
                    events.push(release.pluginId);
                    return { decision: "allow" };
                  },
                },
              ],
        ...(release.providedServices && {
          providedServices: [
            implementFeatureService({
              localId: "label",
              definition: { ...label, id: release.providedServices[0]!.token.id },
              acquire: release.pluginId.includes("slow")
                ? Effect.promise(() => slow.promise).pipe(
                    Effect.as((text: string) => Effect.succeed(text)),
                  )
                : Effect.succeed((text: string) => Effect.succeed(text)),
            }),
          ],
        }),
      },
    }),
  );
  using _composition = { [Symbol.dispose]: installed.dispose };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  await using _view = await mountServiceClient();
  const scope = {
    environmentId: "environment:web-services",
    projectId: "project:services",
    threadId: "thread:services",
  };
  await using screen = await render(
    <AppAtomRegistryProvider>
      {installed.registry.getSnapshot().toolbar.map(({ id, pluginId, Component }) => (
        <HostFeatureClientProvider key={id} pluginId={pluginId} scope={scope}>
          <Component {...({} as ComponentProps<typeof Component>)} />
        </HostFeatureClientProvider>
      ))}
      <UnavailableExtensionsNotice scope={scope} />
    </AppAtomRegistryProvider>,
    { router: false },
  );
  using _timers = fakeTimers();
  await setSession(Object.freeze({}) as RpcSession);
  const refusal = {
    decision: "reject",
    message: expect.stringMatching(/^Required composer validation '.*slow.*' is unavailable\.$/),
  };
  const intent: ComposerIntent = {
    submissionTarget: "provider-turn",
    snapshot: {
      ...scope,
      draftKey: "test",
      text: "plain",
      revision: 1,
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      modelSelection: null,
      availableModels: [],
    },
  };
  // `act` has flushed every update, so these need no retrying and fail at once.
  expect(within(screen.container).queryAllByText("example/healthy", { exact: false })).toHaveLength(
    1,
  );
  expect(within(screen.container).queryAllByText("example/slow", { exact: false })).toHaveLength(0);
  expect(installed.registry.validate(intent)).toMatchObject(refusal);
  expect(events).toEqual(["example/healthy"]);
  expect(within(screen.container).queryAllByRole("status")).toHaveLength(0);

  await act(() => rs.advanceTimersByTimeAsync(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS));
  expect(
    within(screen.container)
      .queryAllByRole("status")
      .map((element) => element.textContent),
  ).toEqual([
    "The example/slow extension is unavailable because a plugin providing a service it needs is unavailable.",
  ]);
  expect(within(screen.container).queryAllByText("example/healthy")).toHaveLength(1);
  expect(installed.registry.validate(intent)).toMatchObject(refusal);
  expect(within(screen.container).queryAllByText("example/slow")).toHaveLength(0);

  await act(async () => {
    slow.resolve();
    await rs.advanceTimersByTimeAsync(0);
  });
  expect(within(screen.container).queryAllByText("example/slow")).toHaveLength(1);
  expect(within(screen.container).queryAllByRole("status")).toHaveLength(0);
  events.length = 0;
  expect(installed.registry.validate(intent)).toEqual({ decision: "allow" });
  expect(events).toEqual(["example/healthy", "example/slow"]);
});

it("answers an optional service called from a layout effect, on mount and after a session change", async () => {
  const { requiredServices, ...rest } = consumer;
  const optional: UiPluginRelease = { ...rest, optionalServices: requiredServices! };
  const results: unknown[] = [];
  // Child layout effects run before the host's own, which is where it retains the owner.
  function Contribution() {
    const client = useFeatureClient();
    useLayoutEffect(() => {
      void call(client).then((result) => results.push(result));
    }, [client]);
    return null;
  }
  const installed = await initializeFederatedUiPlugins(
    { format: 1, plugins: [provider, optional].map((release) => ({ enabled: true, release })) },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions:
          release.pluginId === provider.pluginId
            ? []
            : [{ localId: "action", kind: "toolbar", Component: Contribution }],
        ...(release.pluginId === provider.pluginId && {
          providedServices: [
            implementFeatureService({
              localId: "label",
              definition: label,
              acquire: Effect.succeed((text: string) => Effect.succeed(text)),
            }),
          ],
        }),
      },
    }),
  );
  using _composition = { [Symbol.dispose]: installed.dispose };
  await using _connection = await mountServiceClient();
  await setSession(Object.freeze({}) as RpcSession);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider
        pluginId={optional.pluginId}
        scope={{
          environmentId: "environment:web-services",
          projectId: "project:services",
          // The connection helper holds the default thread, which would hide an early call.
          threadId: "thread:early",
        }}
      >
        {installed.registry.getSnapshot().toolbar.map(({ id, Component }) => (
          <Component key={id} {...({} as ComponentProps<typeof Component>)} />
        ))}
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const answered = { ok: true, value: "probe" };
  await rs.waitFor(() => expect(results).toEqual([answered]));
  await setSession(Object.freeze({}) as RpcSession);
  await rs.waitFor(() => expect(results).toEqual([answered, answered]));
});

it("replaces the service container for a mounted owner without changing the session", async () => {
  const original = await compose();
  using _original = { [Symbol.dispose]: original.dispose };
  await using view = await mountServiceClient();
  await setSession(Object.freeze({}) as RpcSession);
  const before = view.client();
  await expect(call(before)).resolves.toEqual({ ok: true, value: "probe:1" });
  const next = await act(() => compose());
  using _next = { [Symbol.dispose]: next.dispose };
  await original.disposed;
  await expect(call(before)).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await expect(call(view.client())).resolves.toEqual({ ok: true, value: "probe:1" });
  expect(original.events).toEqual(["acquire:1", "call:1", "dispose:1"]);
  expect(next.events).toEqual(["acquire:1", "call:1"]);
});
