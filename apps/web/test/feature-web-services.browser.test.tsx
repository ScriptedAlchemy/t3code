import { createMemoryHistory } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import {
  webServiceConsumerRelease,
  webServiceProviderRelease,
  webThreadLabelService,
  type WebServiceEvent,
} from "@t3tools/plugin-thread-context/web-service-metadata";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { SessionFeatureClientProvider } from "~/federation/featureClient";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { ENVIRONMENT_ID, installFakeEnvironment, threadWithHistory } from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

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
  const owner = {
    environmentId: EnvironmentId.make("service-lifecycle"),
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
  const view = (session: RpcSession | null) => (
    <AppAtomRegistryProvider>
      <SessionFeatureClientProvider
        snapshot={owner}
        session={session}
        config={null}
        canRead={true}
        canOperate={true}
      >
        <Probe />
      </SessionFeatureClientProvider>
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view(null));
  const setSession = (session: RpcSession | null) => screen.rerender(view(session));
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
