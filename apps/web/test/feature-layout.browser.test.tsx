import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { readComposerLayoutGeometry } from "../../../scripts/browser/composer-layout.ts";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";
import "~/index.css";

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

// A separate module gives this unavailable-server scenario its own connection runtime/session.
it.each(["native", "complete"] as const)(
  "keeps federated controls separate in the %s composer when the feature backend is unavailable",
  async (composerLayout) => {
    const previousViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1100, 780);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
    };
    createTestFederationHost();
    const installed = await initializeFederatedFeaturePlugins(
      {
        format: 1,
        ...(composerLayout === "complete" ? { selectedLayout: "t3/composer-layout/complete" } : {}),
        selectedReplacement: "t3/composer-layout/compact",
        plugins: [
          { enabled: true, release: composerLayoutRelease() },
          { enabled: true, release: draftActionRelease() },
        ],
      },
      {
        format: 1,
        plugins: [
          {
            enabled: true,
            release: threadContextRelease("file:///unused-node-fixture/mf-manifest.json"),
          },
        ],
      },
    );
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };
    const thread = threadWithHistory(`feature-context-unavailable-layout-${composerLayout}`, 1);
    using _environment = installFakeEnvironment([thread]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot owns the real router and the independently built contributions.
      router: false,
    });
    const layout = page.getByTestId("federated-composer-layout");
    await expect.element(layout).toBeVisible();
    await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
    if (composerLayout === "complete") {
      await expect.element(page.getByTestId("federated-complete-composer")).toBeVisible();
      expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull();
    } else {
      expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeInstanceOf(
        HTMLElement,
      );
    }
    await expect
      .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
      .toBeVisible();
    await expect.element(page.getByTestId("federated-thread-context")).toBeDisabled();
    await expect
      .element(page.getByTestId("federated-thread-context-status"))
      .toHaveTextContent("Thread context is unavailable for this environment.");

    using _uploadUrl = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
      Effect.succeed({
        attachmentId: `feature-layout-${composerLayout}-image`,
        relativeUrl: "/upload",
        expiresAt: 0,
      }),
    );
    using _uploadStatus = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
    using _uploadSend = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    });
    const bytes = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      ),
      (char) => char.charCodeAt(0),
    );
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
    page
      .getByTestId("composer-editor")
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    const image = page.getByRole("img", { name: "retained.png", exact: true });
    await expect.element(image).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Preview retained.png", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Remove retained.png", exact: true }))
      .toBeVisible();

    for (const width of [1100, 900]) {
      await page.viewport(width, 780);
      try {
        await vi.waitFor(() => {
          const geometry = readComposerLayoutGeometry("federated-thread-context-item");
          expect(
            geometry,
            `The ${composerLayout} composer controls must fit at ${width}px`,
          ).not.toBe(false);
          if (!geometry)
            throw new Error("The composer controls overlap or exceed the host surface.");
          expect(geometry.bounds.length).toBeGreaterThanOrEqual(4);
          expect(geometry.controlsDoNotOverlap).toBe(true);
        });
      } finally {
        await page.screenshot({
          path: `__screenshots__/feature-combined-unavailable-${composerLayout}-${width}.png`,
        });
      }
    }
    await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
    await expect
      .element(page.getByTestId("composer-editor"))
      .toHaveTextContent("Federated draft action");
    await expect.element(image).toBeVisible();
  },
);
