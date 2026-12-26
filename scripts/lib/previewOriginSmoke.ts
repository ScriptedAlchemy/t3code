// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- the packaged-app harness serves its own loopback pages and drives Playwright with plain deadlines
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import type { DesktopBridge } from "@t3tools/contracts/ipc";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import type { Page } from "playwright-core";

const GUEST = "webview[data-preview-tab]";
/** The main process's reason. The renderer's own refusal has no full stop and another title. */
const BLOCKED_REASON = "A browser extension blocked this address.";
/** The server's port scanner may probe `/`, so only these paths show that a rule was bypassed. */
const DENIED_PATHS = ["/direct", "/redirected", "/popup"];

type GuestElement = HTMLElement & {
  getURL(): string;
  isLoading(): boolean;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
};

async function listen(server: NodeHttp.Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fixture port.");
  return `http://127.0.0.1:${address.port}`;
}

/** Two loopback origins that differ only by port. The caller selects a rule for `denied`. */
export async function servePreviewOrigins() {
  const requests = { allowed: [] as string[], denied: [] as string[] };
  const page = (response: NodeHttp.ServerResponse, title: string) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><title>${title}</title><h1>${title}</h1>`);
  };
  const deniedServer = NodeHttp.createServer((request, response) => {
    requests.denied.push(request.url ?? "");
    page(response, "Denied origin");
  });
  const denied = await listen(deniedServer);
  const redirects: Readonly<Record<string, string>> = {
    "/redirect-allowed": "/landed",
    "/redirect-denied": `${denied}/redirected`,
  };
  const allowedServer = NodeHttp.createServer((request, response) => {
    const path = request.url ?? "";
    requests.allowed.push(path);
    const location = redirects[path];
    if (location === undefined) return page(response, "Allowed origin");
    response.writeHead(302, { location, "cache-control": "no-store" }).end();
  });
  const close = async () => {
    for (const server of [allowedServer, deniedServer]) {
      if (!server.listening) continue;
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  };
  try {
    return { allowed: await listen(allowedServer), denied, requests, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}

/** Adds the rule to one release at launch, so only the running app's own selection carries it. */
export function denyPreviewOrigin(
  selection: FeaturePluginSelection,
  pluginId: string,
  origin: string,
): FeaturePluginSelection {
  let selected = false;
  const plugins = selection.plugins.map((plugin) => {
    const { release } = plugin;
    // Formats 1 and 2 cannot declare navigation rules.
    if (release.pluginId !== pluginId || release.format !== 29) return plugin;
    selected = plugin.enabled;
    return {
      ...plugin,
      release: {
        ...release,
        contributions: [
          ...release.contributions,
          {
            localId: "deny-smoke-origin",
            kind: "browser.navigation.deny" as const,
            order: 90,
            origins: [origin] as const,
          },
        ],
      },
    };
  });
  NodeAssert.ok(selected, `No enabled format 29 release of ${pluginId} can carry the rule.`);
  return { ...selection, plugins };
}

/** Drives the real preview guest. The page must show a thread with its right panel closed. */
export async function checkPreviewOriginRules(
  page: Page,
  origins: Awaited<ReturnType<typeof servePreviewOrigins>>,
  artifactsDir: string,
  timeout: number,
) {
  const { allowed, denied, requests } = origins;
  const inGuest = (code: string, userGesture = false) =>
    page.evaluate(
      ({ selector, code, userGesture }) => {
        const guest = document.querySelector<GuestElement>(selector);
        if (!guest) throw new Error("The preview has no Electron guest.");
        return guest.executeJavaScript(code, userGesture);
      },
      { selector: GUEST, code, userGesture },
    );
  const waitForGuest = (url: string) =>
    page.waitForFunction(
      ({ selector, url }) => {
        const guest = document.querySelector<GuestElement>(selector);
        // Playwright stops polling on a Promise. Electron's synchronous getters throw until attached.
        try {
          return guest?.getURL() === url && !guest.isLoading();
        } catch {
          return false;
        }
      },
      { selector: GUEST, url },
      { polling: 100, timeout },
    );
  /** Resolves once Electron finishes or cancels the load, with its error if it has one. */
  const navigate = (url: string) =>
    page.evaluate(
      async ({ selector, url, timeout }) => {
        const tabId = document.querySelector(selector)?.getAttribute("data-preview-tab");
        const preview = (window as unknown as { desktopBridge?: DesktopBridge }).desktopBridge
          ?.preview;
        if (!tabId || !preview) throw new Error("The preview has no desktop tab.");
        return Promise.race([
          preview.navigate(tabId, url).then(
            () => null,
            (error: unknown) => String(error),
          ),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Navigation to ${url} never settled.`)), timeout),
          ),
        ]);
      },
      { selector: GUEST, url, timeout },
    );
  const openPopup = (url: string) =>
    inGuest(
      `(() => {
        window.smokePopup = window.open(${JSON.stringify(url)}, "_blank", "popup,width=400,height=300");
        return window.smokePopup !== null;
      })()`,
      true,
    );
  const waitForAllowedRequest = async (path: string) => {
    const signal = AbortSignal.timeout(timeout);
    while (!requests.allowed.includes(path)) {
      NodeAssert.ok(!signal.aborted, `The allowed origin never received ${path}.`);
      await NodeTimersPromises.setTimeout(50);
    }
  };

  // A dead fixture would also receive no requests.
  NodeAssert.ok((await fetch(`${denied}/ready`)).ok);
  NodeAssert.ok(requests.denied.includes("/ready"));
  NodeFS.mkdirSync(artifactsDir, { recursive: true });

  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("button", { name: "Browser B", exact: true }).click();
  const address = page.locator("input[data-preview-url-input]");
  await address.fill(`${allowed}/start`);
  await address.press("Enter");
  await waitForGuest(`${allowed}/start`);

  await address.fill(`${denied}/direct`);
  await address.press("Enter");
  await page.getByText("Could not open this address", { exact: true }).first().waitFor({ timeout });
  await page.getByText(BLOCKED_REASON).first().waitFor({ timeout });
  NodeAssert.equal(await inGuest("location.href"), `${allowed}/start`);
  await page.screenshot({ path: NodePath.join(artifactsDir, "preview-origin-direct.png") });

  NodeAssert.equal(await navigate(`${allowed}/redirect-allowed`), null);
  await waitForGuest(`${allowed}/landed`);
  const redirectOutcome = await navigate(`${allowed}/redirect-denied`);
  NodeAssert.ok(requests.allowed.includes("/redirect-denied"), "The redirect was never served.");
  NodeAssert.equal(await inGuest("location.href"), `${allowed}/landed`);

  NodeAssert.equal(await openPopup(`${allowed}/popup`), true, "The allowed popup did not open.");
  await waitForAllowedRequest("/popup");
  await inGuest("window.smokePopup.close()");
  NodeAssert.equal(await openPopup(`${denied}/popup`), false, "The denied popup opened.");
  NodeAssert.equal(await inGuest("location.href"), `${allowed}/landed`);

  NodeAssert.deepEqual(
    requests.denied.filter((path) => DENIED_PATHS.includes(path)),
    [],
    "The denied origin received a preview request.",
  );
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, "preview-origin-rules.json"),
    JSON.stringify({ allowed, denied, redirectOutcome, requests }, null, 2),
  );
}
