import { createMemoryHistory } from "@tanstack/react-router";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { FeatureClient } from "@t3tools/plugin-api/feature-client";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureServiceInvocation, FeatureServices } from "@t3tools/plugin-api/feature-services";
import {
  webServiceConsumerIdentity,
  webServiceConsumerRelease,
  webServiceProviderIdentity,
  webServiceProviderRelease,
  webThreadLabelService,
} from "@t3tools/plugin-thread-context/web-service-metadata";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { loadHostRemote } from "~/federation/host";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { mountServiceClient, setSession } from "./feature-service-client";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

type WebRemote =
  | typeof import("@t3tools/plugin-thread-context/web-service-provider")
  | typeof import("@t3tools/plugin-thread-context/web-service-consumer");

async function install(...releases: FeaturePluginRelease[]) {
  const events: string[] = [];
  const identities = new Set<WebRemote["runtimeIdentity"]>();
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) },
    async (release) => {
      const remote = await loadHostRemote<WebRemote>(release.artifacts.web);
      remote.runtimeIdentity.events = events;
      identities.add(remote.runtimeIdentity);
      return remote;
    },
  );
  expect(identities.size).toBe(releases.length);
  for (const identity of identities) {
    expect(identity.FeatureServiceInvocation).toBe(FeatureServiceInvocation);
    expect(identity.FeatureServices).toBe(FeatureServices);
    expect(identity.effectGen).toBe(Effect.gen);
  }
  return { events, [Symbol.dispose]: installed.dispose };
}

async function openThread(id: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${id}`] }));
  await router.load();
  return router;
}

it("revokes an emitted service on disconnect and re-acquires it for a replacement session", async () => {
  createTestFederationHost();
  using installed = await install(webServiceProviderRelease(), webServiceConsumerRelease());
  await using view = await mountServiceClient();
  const call = (client: FeatureClient) =>
    client.service!(
      webServiceConsumerIdentity.pluginId,
      "label",
      webThreadLabelService,
      "from probe",
    );
  const expected = {
    ok: true,
    value: {
      label: "Web: from probe",
      threadId: "thread:services",
      providerPluginId: webServiceProviderIdentity.pluginId,
      consumerPluginId: webServiceConsumerIdentity.pluginId,
    },
  };
  await setSession(Object.freeze({}) as RpcSession);
  const previous = view.client();
  await expect(call(previous)).resolves.toEqual(expected);
  await setSession(null);
  await vi.waitFor(() => expect(installed.events.at(-1)).toBe("provider:dispose"));
  await expect(call(view.client())).resolves.toMatchObject({ ok: false, code: "unavailable" });
  await setSession(Object.freeze({}) as RpcSession);
  await expect(call(view.client())).resolves.toEqual(expected);
  await expect(call(previous)).resolves.toMatchObject({ ok: false, code: "cancelled" });
  expect(installed.events).toEqual([
    "provider:activate",
    "consumer:activate",
    "provider:acquire",
    "call:thread:services",
    "provider:dispose",
    "provider:acquire",
    "call:thread:services",
  ]);
});

it("loads the provider before the selected consumer and releases its thread on navigation and unmount", async () => {
  createTestFederationHost();
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1200, 850);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  using installed = await install(webServiceConsumerRelease(), webServiceProviderRelease());
  expect(installed.events).toEqual(["provider:activate", "consumer:activate"]);
  const first = threadWithHistory("service-first", 1);
  const second = threadWithHistory("service-second", 1);
  using _environment = installFakeEnvironment([first, second]);
  const router = await openThread(first.id);
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // AppRoot owns the real router and the synthetic connection.
    router: false,
  });
  const action = page.getByTestId("federated-web-service");
  const result = page.getByTestId("federated-web-service-status");
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect.element(result).toHaveTextContent(`Web: from consumer (${first.id})`);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect.element(result).toHaveTextContent(`Web: from consumer (${second.id})`);
  await screen.unmount();
  await vi.waitFor(() =>
    expect(installed.events).toEqual([
      "provider:activate",
      "consumer:activate",
      "provider:acquire",
      `call:${first.id}`,
      "provider:dispose",
      "provider:acquire",
      `call:${second.id}`,
      "provider:dispose",
    ]),
  );
});

it("reports withheld extensions above the host controls and removes the notices on recovery", async () => {
  createTestFederationHost();
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(390, 844);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  const consumer = webServiceConsumerRelease();
  const provider = webServiceProviderRelease();
  using missing = await install(consumer);
  expect(missing.events).toEqual([]);
  const first = threadWithHistory("service-missing", 1);
  const second = threadWithHistory("service-running", 1);
  const running = {
    ...second,
    runs: second.runs.map((run) => ({ ...run, status: "running" as const, completedAt: null })),
  };
  using _environment = installFakeEnvironment([first, running], { acceptCommands: true });
  const router = await openThread(first.id);
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // Exercise ChatComposer even when the extension snapshot is disabled.
    router: false,
  });
  const notice = screen.getByTestId("unavailable-extensions");
  const action = page.getByTestId("federated-web-service");
  const missingMessage = `The ${webServiceConsumerIdentity.pluginId} extension is unavailable because no loaded plugin provides a service it needs.`;
  await expect.element(notice).toHaveTextContent(missingMessage);
  await expect.element(notice).toHaveAttribute("role", "status");
  expect(action.elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Expand composer" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("still typing");
  await expect.element(editor).toMatchTextContent(/still typing/);
  const send = screen.getByRole("button", { name: "Submit message" });
  await expect.element(send).toBeEnabled();
  using mismatch = await act(() => install(webServiceConsumerRelease("2"), provider));
  expect(mismatch.events).toEqual(["provider:activate"]);
  await expect.element(notice).toHaveTextContent(missingMessage);
  expect(action.elements()).toHaveLength(0);

  using both = await act(() =>
    install(consumer, {
      ...provider,
      requiredServices: [{ ...consumer.requiredServices[0], providers: ["fixture/missing"] }],
    }),
  );
  expect(both.events).toEqual([]);
  const messages = notice.getByRole("listitem").elements();
  expect(messages).toHaveLength(2);
  const text = messages.map((message) => message.textContent?.trim());
  expect(text).toEqual(
    expect.arrayContaining([
      `The ${webServiceConsumerIdentity.pluginId} extension is unavailable because a plugin providing a service it needs is unavailable.`,
      `The ${webServiceProviderIdentity.pluginId} extension is unavailable because no loaded plugin provides a service it needs.`,
    ]),
  );
  expect(notice.element().textContent).toBe(text.join("\n"));
  expect(messages.every((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(messages[0]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    messages[1]!.getBoundingClientRect().top,
  );
  expect(notice.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    send.element().getBoundingClientRect().top,
  );
  await expect.element(send).toBeInViewport();
  await send.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: first.id,
        text: "still typing",
      }),
    ),
  );

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${running.id}` }));
  const stop = screen.getByRole("button", { name: "Stop generation" });
  await expect.element(stop).toBeEnabled();
  expect(notice.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    stop.element().getBoundingClientRect().top,
  );
  await expect.element(stop).toBeInViewport();
  await stop.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.stop", threadId: running.id }),
    ),
  );
  await page.viewport(1100, 780);
  using _recovered = await act(() => install(consumer, provider));
  await expect.element(action).toBeEnabled();
  expect(notice.elements()).toHaveLength(0);
});
