import { createMemoryHistory } from "@tanstack/react-router";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { FeatureClient } from "@t3tools/plugin-api/feature-client";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import { FeatureServiceInvocation, FeatureServices } from "@t3tools/plugin-api/feature-services";
import {
  webServiceConsumerIdentity,
  webServiceConsumerRelease,
  webServiceProviderIdentity,
  webServiceProviderRelease,
  webThreadLabelService,
} from "@t3tools/plugin-thread-context/web-service-metadata";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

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
import { within } from "@testing-library/dom";
import { pressKeys, accessibleName } from "./browserActions";

type WebRemote =
  | typeof import("@t3tools/plugin-thread-context/web-service-provider")
  | typeof import("@t3tools/plugin-thread-context/web-service-consumer");

async function install(...releases: FeaturePluginRelease[]) {
  const events: string[] = [];
  const identities = new Set<WebRemote["runtimeIdentity"]>();
  let provider: WebRemote["runtimeIdentity"] | undefined;
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) },
    async (release) => {
      const remote = await loadHostRemote<WebRemote>(release.artifacts.web);
      remote.runtimeIdentity.events = events;
      if (release.pluginId === webServiceProviderIdentity.pluginId) {
        provider = remote.runtimeIdentity;
        provider.failNextAcquisition = false;
      }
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
  return {
    events,
    failNextAcquisition() {
      if (!provider) throw new Error("Missing emitted provider.");
      provider.failNextAcquisition = true;
    },
    [Symbol.dispose]: installed.dispose,
  };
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
  await rs.waitFor(() => expect(installed.events.at(-1)).toBe("provider:dispose"));
  await expect(call(view.client())).resolves.toMatchObject({ ok: false, code: "unavailable" });
  await setSession(Object.freeze({}) as RpcSession);
  const reconnected = view.client();
  await expect(call(reconnected)).resolves.toEqual(expected);
  await expect(call(previous)).resolves.toMatchObject({ ok: false, code: "cancelled" });
  const replacement = Object.freeze({}) as RpcSession;
  await setSession(replacement);
  await expect(call(reconnected)).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await expect(call(view.client())).resolves.toEqual(expected);
  await setSession(replacement);
  expect(installed.events).toEqual([
    "provider:activate",
    "consumer:activate",
    "provider:acquire",
    "call:thread:services",
    "provider:dispose",
    "provider:acquire",
    "call:thread:services",
    "provider:dispose",
    "provider:acquire",
    "call:thread:services",
  ]);
});

it("withdraws the consumer only on a failed thread and reacquires it on navigation", async () => {
  createTestFederationHost();
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1200, 850);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  using installed = await install(webServiceConsumerRelease(), webServiceProviderRelease());
  expect(installed.events).toEqual(["provider:activate", "consumer:activate"]);
  const first = threadWithHistory("service-first", 1);
  const second = threadWithHistory("service-second", 1);
  const failed = threadWithHistory("service-failed", 1);
  using _environment = installFakeEnvironment([first, failed, second]);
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
  await expect.element(result).toContainText(`Web: from consumer (${first.id})`);
  installed.failNextAcquisition();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${failed.id}` }));
  const notice = screen.getByTestId("unavailable-extensions");
  await expect
    .element(notice)
    .toContainText(
      `The ${webServiceConsumerIdentity.pluginId} extension is unavailable because a plugin providing a service it needs is unavailable.`,
    );
  await expect.element(action).not.toBeAttached();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expect(installed.events.slice(-3)).toEqual([
    "provider:dispose",
    "provider:acquire",
    "provider:dispose",
  ]);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await expect.element(notice).not.toBeAttached();
  await action.click();
  await expect.element(result).toContainText(`Web: from consumer (${second.id})`);
  await screen.unmount();
  await rs.waitFor(() =>
    expect(installed.events).toEqual([
      "provider:activate",
      "consumer:activate",
      "provider:acquire",
      `call:${first.id}`,
      "provider:dispose",
      "provider:acquire",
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
  await expect.element(notice).toContainText(missingMessage);
  await expect.element(notice).toHaveAttribute("role", "status");
  expect(within(document.body).queryAllByTestId("federated-web-service")).toHaveLength(0);
  await page.getByRole("button", { name: "Expand composer" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeFocused();
  await pressKeys("still typing");
  await expect.element(editor).toContainText(/still typing/);
  const send = screen.getByRole("button", { name: "Submit message" });
  await expect.element(send).toBeEnabled();
  using mismatch = await act(() => install(webServiceConsumerRelease("2"), provider));
  expect(mismatch.events).toEqual(["provider:activate"]);
  await expect.element(notice).toContainText(missingMessage);
  expect(within(document.body).queryAllByTestId("federated-web-service")).toHaveLength(0);

  using both = await act(() =>
    install(consumer, {
      ...provider,
      requiredServices: [{ ...consumer.requiredServices[0], providers: ["fixture/missing"] }],
    }),
  );
  expect(both.events).toEqual([]);
  const messages = within(
    within(screen.container).getByTestId("unavailable-extensions"),
  ).queryAllByRole("listitem");
  expect(messages).toHaveLength(2);
  const text = messages.map((message) => message.textContent?.trim());
  expect(text).toEqual(
    expect.arrayContaining([
      `The ${webServiceConsumerIdentity.pluginId} extension is unavailable because a plugin providing a service it needs is unavailable.`,
      `The ${webServiceProviderIdentity.pluginId} extension is unavailable because no loaded plugin provides a service it needs.`,
    ]),
  );
  expect(within(screen.container).getByTestId("unavailable-extensions").textContent).toBe(
    text.join("\n"),
  );
  expect(messages.every((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(messages[0]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    messages[1]!.getBoundingClientRect().top,
  );
  expect(
    within(screen.container).getByTestId("unavailable-extensions").getBoundingClientRect().bottom,
  ).toBeLessThanOrEqual(
    within(screen.container)
      .getByRole("button", { name: accessibleName("Submit message", false) })
      .getBoundingClientRect().top,
  );
  await expect.element(send).toBeInViewport();
  const expectReachable = (control: Element) => {
    const rect = control.getBoundingClientRect();
    expect(
      control.contains(
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
      ),
    ).toBe(true);
  };
  await expect.element(editor).toContainText(/still typing/);
  expectReachable(
    within(screen.container).getByRole("button", { name: accessibleName("Submit message", false) }),
  );
  await send.click();
  await rs.waitFor(() =>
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
  expect(
    within(screen.container).getByTestId("unavailable-extensions").getBoundingClientRect().bottom,
  ).toBeLessThanOrEqual(
    within(screen.container)
      .getByRole("button", { name: accessibleName("Stop generation", false) })
      .getBoundingClientRect().top,
  );
  await expect.element(stop).toBeInViewport();
  expectReachable(
    within(screen.container).getByRole("button", {
      name: accessibleName("Stop generation", false),
    }),
  );
  await stop.click();
  await rs.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.stop", threadId: running.id }),
    ),
  );
  using recovered = await act(() => install(consumer, provider));
  await expect.element(action).toBeEnabled();
  await expect.element(action).toBeInViewport();
  expect(within(screen.container).queryAllByTestId("unavailable-extensions")).toHaveLength(0);
  expect([window.innerWidth, window.innerHeight]).toEqual([390, 844]);
  expectReachable(within(document.body).getByTestId("federated-web-service"));
  await action.click();
  await expect
    .element(page.getByTestId("federated-web-service-status"))
    .toContainText(`Web: from consumer (${running.id})`);
  expect(recovered.events.filter((event) => event.startsWith("call:"))).toEqual([
    `call:${running.id}`,
  ]);
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(1);
  expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toHaveLength(1);
});

it.each([false, true])(
  "honors required=%s when a validator's service fails, then validates again on recovery",
  async (required) => {
    createTestFederationHost();
    const width = window.innerWidth;
    const height = window.innerHeight;
    await page.viewport(390, 844);
    await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
    const calls: string[] = [];
    const consumer = webServiceConsumerRelease();
    const check = { localId: "check", kind: "composer.intent.validate" as const };
    // A validator can be the consumer's only contribution, with no toolbar owning its services.
    const selected = {
      ...consumer,
      contributions: [
        ...(required ? [] : consumer.contributions),
        { ...check, order: 1, required },
      ],
    };
    const installed = await initializeFederatedFeaturePlugins(
      undefined,
      {
        format: 1,
        plugins: [selected, webServiceProviderRelease()].map((release) => ({
          enabled: true,
          release,
        })),
      },
      async (release) => {
        const remote = await loadHostRemote<WebRemote>(release.artifacts.web);
        if (release.pluginId === webServiceProviderIdentity.pluginId) {
          remote.runtimeIdentity.failNextAcquisition = true;
          return remote;
        }
        const validate = (intent: ComposerIntent) => {
          calls.push(intent.snapshot.text);
          return { decision: "reject", message: "Review this draft" };
        };
        return {
          uiPlugin: {
            ...remote.uiPlugin,
            contributions: [
              ...(required ? [] : remote.uiPlugin.contributions),
              { ...check, validate },
            ],
          },
        };
      },
    );
    using _installed = { [Symbol.dispose]: installed.dispose };
    const first = threadWithHistory(`validation-failed-${required}`, 1);
    const next = threadWithHistory(`validation-recovered-${required}`, 1);
    using _environment = installFakeEnvironment([first, next], { acceptCommands: true });
    const router = await openThread(first.id);
    await using screen = await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      router: false,
    });
    const notice = screen.getByTestId("unavailable-extensions");
    await expect
      .element(notice)
      .toContainText(
        `The ${consumer.pluginId} extension is unavailable because a plugin providing a service it needs is unavailable.`,
      );
    const send = screen.getByRole("button", { name: "Submit message" });
    const submit = async (text: string) => {
      const expand = screen.getByRole("button", { name: "Expand composer" });
      if (
        within(screen.container).queryAllByRole("button", {
          name: accessibleName("Expand composer", false),
        }).length
      )
        await expand.click();
      const editor = screen.getByTestId("composer-editor");
      await editor.click();
      await pressKeys(text);
      await expect.element(editor).toContainText(text);
      await send.click();
    };
    const messages = () => dispatchedCommands().filter(({ type }) => type === "message.dispatch");
    await submit("plain text");
    if (required) {
      await expect
        .element(
          screen.getByText(
            `Required composer validation '${consumer.pluginId}/check' is unavailable.`,
          ),
        )
        .toBeVisible();
      expect(messages()).toEqual([]);
    } else {
      await rs.waitFor(() =>
        expect(messages()).toMatchObject([{ threadId: first.id, text: "plain text" }]),
      );
    }
    expect(calls).toEqual([]);
    await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${next.id}` }));
    await expect.element(notice).not.toBeAttached();
    await submit("recovered");
    await expect.element(screen.getByText("Review this draft")).toBeVisible();
    expect(calls).toEqual(["recovered"]);
    expect(messages()).toHaveLength(required ? 0 : 1);
  },
);
