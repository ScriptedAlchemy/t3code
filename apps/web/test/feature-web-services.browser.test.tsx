import { featureOperationCatalog } from "@t3tools/plugin-api/feature-release";
import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import type * as Context from "effect/Context";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import * as Effect from "effect/Effect";
import {
  webServiceConsumerRelease,
  webServiceProviderRelease,
  webThreadLabelService,
  webServiceViewsIdentity,
  webServiceViewsRelease,
  type WebServiceEvent,
} from "@t3tools/plugin-thread-context/web-service-metadata";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { HostViewSurface } from "~/components/plugins/HostViewSurface";
import { WorkspaceResourceView } from "~/components/plugins/WorkspaceResourceView";
import { WorkspaceHostContext } from "~/components/plugins/workspaceHostContext";
import { createWorkspaceObservationOwner } from "~/components/plugins/workspaceObservations";
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { PluginPageSurface } from "~/components/plugins/PluginPageSurface";
import { SettingsScopeProvider } from "~/components/settings/SettingsScopeContext";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { getWebServiceContainer } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { I18nProvider } from "~/i18n/I18nProvider";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const lifecycle = vi.hoisted(() => ({ environment: "service-lifecycle" }));
type ConnectionValue = AsyncResult.AsyncResult<
  readonly [{ readonly phase: "connected" }, Option.Option<RpcSession>] | null
>;
const lifecycleConnection = Atom.make<ConnectionValue>(AsyncResult.success(null));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  return {
    ...runtime,
    environmentConnectionAtom: (...args) =>
      args[1] === lifecycle.environment
        ? (lifecycleConnection as ReturnType<typeof runtime.environmentConnectionAtom>)
        : runtime.environmentConnectionAtom(...args),
  };
});

const PROVIDER_ENTRY = "/federation/web-service-provider-fixture/mf-manifest.json";
const CONSUMER_ENTRY = "/federation/web-service-consumer-fixture/mf-manifest.json";

const events = (): WebServiceEvent[] => globalThis.__t3WebServiceFixtureEvents ?? [];
const resetEvents = () => {
  globalThis.__t3WebServiceFixtureEvents = [];
};

/** A missing provider means it is not selected at all, so nothing provides the consumer's service. */
async function boot(options: { readonly missingProvider?: boolean } = {}) {
  resetEvents();
  createTestFederationHost();
  const consumer = webServiceConsumerRelease(CONSUMER_ENTRY, options);
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      ...(options.missingProvider === true
        ? []
        : [{ enabled: true, release: webServiceProviderRelease(PROVIDER_ENTRY) }]),
      { enabled: true, release: consumer },
    ],
  });
  return {
    consumer,
    dispose: () => installed.dispose(),
  };
}

function mount(threads: ReturnType<typeof threadWithHistory>[]) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threads[0]!.id}`] }),
  );
  return router;
}

it("releases a mounted web service on disconnect and revokes the old client on replacement", async () => {
  const plugins = await boot();
  using _plugins = { [Symbol.dispose]: plugins.dispose };
  using _reset = {
    [Symbol.dispose]: () => appAtomRegistry.set(lifecycleConnection, AsyncResult.success(null)),
  };
  const owner = {
    environmentId: EnvironmentId.make(lifecycle.environment),
    projectId: "owned-project",
    threadId: "owned-thread",
    draftKey: "owned-thread",
    revision: 0,
    text: "",
    attachmentCount: 0,
    canEdit: false,
    canSubmit: false,
    disabledReason: null,
    isRunning: false,
  };
  const setSession = (session: RpcSession | null) =>
    act(() =>
      appAtomRegistry.set(
        lifecycleConnection,
        AsyncResult.success(
          session === null ? null : [{ phase: "connected" }, Option.some(session)],
        ),
      ),
    );
  let current: FeatureClient | undefined;
  function Probe() {
    const client = useFeatureClient();
    return (
      <button
        type="button"
        onClick={() => {
          current = client;
        }}
      >
        Capture client
      </button>
    );
  }
  const call = (client: FeatureClient) =>
    client.service(plugins.consumer.pluginId, "label", webThreadLabelService, "from probe");
  using _connectionAtom = { [Symbol.dispose]: appAtomRegistry.mount(lifecycleConnection) };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider scope={owner}>
        <Probe />
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>,
  );
  await setSession(Object.freeze({}) as RpcSession);
  await screen.getByRole("button", { name: "Capture client" }).click();
  const first = current!;
  await expect(call(first)).resolves.toMatchObject({ ok: true });
  await setSession(null);
  expect(events().map(({ phase }) => phase)).toEqual(["acquire", "call", "dispose"]);
  await expect(call(first)).resolves.toMatchObject({ ok: false });
  await setSession(Object.freeze({}) as RpcSession);
  await screen.getByRole("button", { name: "Capture client" }).click();
  await expect(call(current!)).resolves.toMatchObject({ ok: true });
  await expect(call(first)).resolves.toMatchObject({ ok: false });
  expect(events().map(({ phase }) => phase)).toEqual([
    "acquire",
    "call",
    "dispose",
    "acquire",
    "call",
  ]);
});

function ScopedViews({
  scope,
  rows,
  navigation = false,
  deviceSettings = false,
}: {
  scope: PluginPageScope;
  rows: ReadonlyArray<string>;
  navigation?: boolean;
  deviceSettings?: boolean;
}) {
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <HostViewSurface
          surface="timeline.message"
          scope={scope}
          data={{ messageId: "host", role: "assistant", text: "Host preview", streaming: false }}
        >
          <span data-testid="host-only-preview">Host preview</span>
        </HostViewSurface>
        {rows.map((messageId) => (
          <HostViewSurface
            key={messageId}
            surface="timeline.actions"
            scope={scope}
            data={{ messageId, role: "assistant", text: "Message", streaming: false }}
          />
        ))}
        {navigation && (
          <PluginPageSurface
            id={`${webServiceViewsIdentity.pluginId}/page`}
            kind="navigation.page"
            scope={scope}
          />
        )}
        {deviceSettings && (
          <SettingsScopeProvider search={{}} onChange={() => {}} deviceOnly>
            <PluginPageSurface
              id={`${webServiceViewsIdentity.pluginId}/settings`}
              kind="settings.page"
              scope={scope}
            />
          </SettingsScopeProvider>
        )}
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}

it("invokes a thread service from workspace and attachment previews owned by that thread", async () => {
  resetEvents();
  createTestFederationHost();
  const release = webServiceViewsRelease(CONSUMER_ENTRY);
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      { enabled: true, release: webServiceProviderRelease(PROVIDER_ENTRY) },
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("file-service-owner", 1);
  using _environment = installFakeEnvironment([thread]);
  using _file = answerRpc(WS_METHODS.projectsReadFile, (_input) =>
    Effect.succeed({
      relativePath: "workspace.txt",
      contents: "workspace",
      byteLength: 9,
      truncated: false,
    }),
  );
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  const scope = { ...threadRef, projectId: PROJECT_ID };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <WorkspaceHostContext
        value={{
          scope,
          connection: null,
          captures: createWorkspaceObservationOwner(scope),
          canCapture: false,
          canReadFiles: true,
          canReadScreens: false,
          resourceAllowed: () => true,
        }}
      >
        <WorkspaceResourceView resource={{ kind: "file", ...threadRef, path: "workspace.txt" }} />
      </WorkspaceHostContext>
      <AttachmentFilePreview
        name="attachment.txt"
        mimeType="text/plain"
        sizeBytes={10}
        file={new Blob(["attachment"])}
        threadRef={threadRef}
      />
    </AppAtomRegistryProvider>,
  );
  for (const name of ["workspace.txt", "attachment.txt"]) {
    await screen.getByTestId(`scoped-service-${name}`).click();
    await expect
      .element(screen.getByTestId(`scoped-feature-status-${name}`))
      .toHaveTextContent(`Web: ${name} (${thread.id})`);
  }
});

it("gives emitted views and pages scoped clients, leases shared services, and revokes removed views without borrowing a device-settings environment", async () => {
  resetEvents();
  globalThis.__t3WebServiceViewProbes = {};
  createTestFederationHost();
  const release = webServiceViewsRelease(CONSUMER_ENTRY);
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      { enabled: true, release: webServiceProviderRelease(PROVIDER_ENTRY) },
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("web-service-view", 1);
  using _environment = installFakeEnvironment([thread], {
    featurePlugins: [
      {
        ...webServiceViewsIdentity,
        available: true,
        generation: "view-generation",
        ...featureOperationCatalog(release.operations),
      },
    ],
  });
  const requests: PluginOperationInput[] = [];
  using _queries = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    requests.push(input);
    return Effect.succeed<PluginOperationResult>({
      requestId: input.requestId,
      value: { ...input.scope, projectTitle: "Scoped project", threadTitle: "Scoped query" },
    });
  });
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id };
  await using screen = await render(<ScopedViews scope={scope} rows={[]} />);
  await expect.element(screen.getByTestId("host-only-preview")).toBeVisible();
  expect(getWebServiceContainer().acquired()).toHaveLength(0);
  expect(events()).toEqual([]);

  await screen.rerender(<ScopedViews scope={scope} rows={["first", "peer"]} navigation />);
  await expect.element(screen.getByTestId("scoped-query-first")).toBeEnabled();
  await screen.getByTestId("scoped-service-first").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-first"))
    .toHaveTextContent(`Web: first (${thread.id})`);
  await screen.getByTestId("scoped-query-first").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-first"))
    .toHaveTextContent("Scoped query");
  await screen.getByTestId("scoped-service-page").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-page"))
    .toHaveTextContent(`Web: page (${thread.id})`);
  await screen.getByTestId("scoped-query-page").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-page"))
    .toHaveTextContent("Scoped query");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    pluginId: webServiceViewsIdentity.pluginId,
    releaseId: webServiceViewsIdentity.releaseId,
    generation: "view-generation",
    operationId: "thread-context",
    scope,
  });
  expect(events().filter((event) => event.phase === "acquire")).toHaveLength(1);
  const retained = globalThis.__t3WebServiceViewProbes.first!;
  await expect(retained.query("another-thread")).resolves.toMatchObject({
    ok: false,
    code: "invalid-scope",
  });
  expect(requests).toHaveLength(2);

  await screen.rerender(<ScopedViews scope={scope} rows={["peer"]} navigation />);
  await expect(retained.service()).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await expect(retained.query()).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await screen.getByTestId("scoped-service-peer").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-peer"))
    .toHaveTextContent(`Web: peer (${thread.id})`);
  expect(events()).toEqual([
    { phase: "acquire" },
    { phase: "call", threadId: thread.id },
    { phase: "call", threadId: thread.id },
    { phase: "call", threadId: thread.id },
  ]);

  await screen.rerender(<ScopedViews scope={scope} rows={[]} deviceSettings />);
  await vi.waitFor(() =>
    expect(events().filter((event) => event.phase === "dispose")).toHaveLength(1),
  );
  await screen.getByTestId("scoped-service-settings").click();
  await expect
    .element(screen.getByTestId("scoped-feature-status-settings"))
    .toHaveTextContent("unavailable");
  await expect.element(screen.getByTestId("scoped-query-settings")).toBeDisabled();
  expect(getWebServiceContainer().acquired()).toHaveLength(0);
  expect(requests).toHaveLength(2);
});

it("a web contribution calls its provider through the scoped service and the service follows the mounted thread", async () => {
  const first = threadWithHistory("web-service-first", 1);
  const second = threadWithHistory("web-service-second", 1);
  const plugins = await boot();
  using _plugins = { [Symbol.dispose]: plugins.dispose };
  using _environment = installFakeEnvironment([first, second]);
  const router = mount([first, second]);
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const action = page.getByTestId("federated-web-service");
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect
    .element(page.getByTestId("federated-web-service-status"))
    .toHaveTextContent(`Web: from consumer (${first.id})`);
  expect(events()).toEqual([{ phase: "acquire" }, { phase: "call", threadId: first.id }]);

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect
    .element(page.getByTestId("federated-web-service-status"))
    .toHaveTextContent(`Web: from consumer (${second.id})`);
  // The thread-scoped service was finalized on switch and re-acquired for the next thread.
  expect(events()).toEqual([
    { phase: "acquire" },
    { phase: "call", threadId: first.id },
    { phase: "dispose" },
    { phase: "acquire" },
    { phase: "call", threadId: second.id },
  ]);
  await screen.unmount();
});

it("a missing provider withholds the consumer with a visible reason while the composer keeps working", async () => {
  const thread = threadWithHistory("web-service-missing", 1);
  const plugins = await boot({ missingProvider: true });
  using _plugins = { [Symbol.dispose]: plugins.dispose };
  using _environment = installFakeEnvironment([thread]);
  const router = mount([thread]);
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  // The withheld contribution never mounts; the notice explains why.
  await expect
    .element(page.getByTestId("unavailable-extensions"))
    .toHaveTextContent(
      "The t3/web-service-consumer-fixture extension is unavailable because no loaded plugin provides a service it needs.",
    );
  expect(page.getByTestId("federated-web-service").elements()).toHaveLength(0);
  await expect
    .element(page.getByTestId("unavailable-extensions"))
    .toHaveTextContent(
      "The t3/web-service-consumer-fixture extension is unavailable because no loaded plugin provides a service it needs.",
    );
  // The rest of the composer is unaffected.
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("still typing");
  await expect.element(editor).toMatchTextContent(/still typing/);
  expect(events()).toEqual([]);
  await screen.unmount();
});
