// oxlint-disable effecttsgo/node-builtin-import -- Rstest invokes commands on its Playwright host.
import * as NodePath from "node:path";
import type { BrowserCommand, BrowserCommandContext } from "@rstest/core";
import type { InferBrowserCommands } from "@rstest/browser";
import type { BrowserContext, CDPSession, Page } from "playwright";

import { realTab, type RealTabAction } from "./realTabs";

type Context = BrowserCommandContext<{ page: Page; context: BrowserContext }>;
type CdpMethod = Parameters<CDPSession["send"]>[0];
type CdpParams = Parameters<CDPSession["send"]>[1];

const heldKeys = new WeakMap<Page, Set<string>>();

async function releaseKeys(page: Page) {
  for (const key of heldKeys.get(page) ?? []) await page.keyboard.up(key);
  heldKeys.delete(page);
}

const sessions = new WeakMap<Page, Promise<CDPSession>>();
const cdpSession = (page: Page) => {
  const existing = sessions.get(page);
  if (existing) return existing;
  const created = page.context().newCDPSession(page);
  sessions.set(page, created);
  return created;
};

interface RequestTrace {
  startedBy: "Fetch.requestPaused" | "Network.requestWillBeSent";
  paused: { networkId?: string }[];
  failed: { requestId: string; canceled?: boolean }[];
  session: CDPSession;
}

const traces = new WeakMap<Page, RequestTrace>();

async function startRequestTrace({ provider }: Context, startedBy: RequestTrace["startedBy"]) {
  const session = await provider.context.newCDPSession(provider.page);
  const trace: RequestTrace = { session, startedBy, paused: [], failed: [] };
  traces.set(provider.page, trace);
  session.on("Network.loadingFailed", (event) => trace.failed.push(event));
  return trace;
}

interface ArchiveTrace {
  session: CDPSession;
  heldNetworkId?: string;
  failed: unknown[];
}
const archiveTraces = new WeakMap<Page, ArchiveTrace>();

export const browserCommands = {
  async resetPointer({ provider }: Context) {
    await releaseKeys(provider.page);
    await provider.page.mouse.move(-1, -1);
  },
  pointerDown: ({ provider }: Context) => provider.page.mouse.down(),
  pointerUp: ({ provider }: Context) => provider.page.mouse.up(),
  wheel: ({ provider }: Context, deltaX: number, deltaY: number) =>
    provider.page.mouse.wheel(deltaX, deltaY),
  realTab: ({ provider }: Context, name: string, action: RealTabAction) =>
    realTab(provider, name, action),
  async sendCdp({ provider }: Context, method: CdpMethod, params?: CdpParams) {
    await (await cdpSession(provider.page)).send(method, params);
  },
  async captureLaidOutText({ provider }: Context) {
    const session = await cdpSession(provider.page);
    const { documents, strings } = await session.send("DOMSnapshot.captureSnapshot", {
      computedStyles: [],
    });
    return documents
      .flatMap(({ layout }) => layout.text.map((index) => strings[index] ?? ""))
      .join("");
  },
  async screenshot({ provider, testPath }: Context, { path }: { path: string }) {
    await provider.page.screenshot({ path: NodePath.resolve(NodePath.dirname(testPath), path) });
  },
  async pressKeys({ provider }: Context, keys: string, release = false) {
    const { page } = provider;
    const { keyboard } = page;
    const held = heldKeys.get(page) ?? new Set<string>();
    heldKeys.set(page, held);
    for (const key of keys.match(/\{[^}]+\}|[^{}]+|[{}]/gu) ?? []) {
      if (!key.startsWith("{") || key.length === 1) {
        await keyboard.type(key);
      } else if (key.startsWith("{/")) {
        const released = key.slice(2, -1);
        await keyboard.up(released);
        held.delete(released);
      } else if (key.endsWith(">}")) {
        const pressed = key.slice(1, -2);
        if (held.has(pressed)) await keyboard.up(pressed);
        await keyboard.down(pressed);
        held.add(pressed);
      } else {
        await keyboard.press(key.slice(1, -1));
      }
    }
    if (release) await releaseKeys(page);
  },
  async traceRequests(context: Context, urlPattern: string) {
    const { session, paused } = await startRequestTrace(context, "Fetch.requestPaused");
    session.on("Fetch.requestPaused", (event) => paused.push(event));
    await session.send("Network.enable");
    await session.send("Fetch.enable", { patterns: [{ urlPattern }] });
  },
  // Follows requests the test server holds open under /__test-pending/, without interception.
  async tracePendingRequests(context: Context) {
    const { session, paused } = await startRequestTrace(context, "Network.requestWillBeSent");
    session.on("Network.requestWillBeSent", ({ requestId, request }) => {
      if (request.url.includes("/__test-pending/")) paused.push({ networkId: requestId });
    });
    await session.send("Network.enable");
  },
  takePausedRequests: ({ provider }: Context) => traces.get(provider.page)!.paused.splice(0),
  takeFailedRequests: ({ provider }: Context) => traces.get(provider.page)!.failed.splice(0),
  async waitForPausedRequest({ provider }: Context, index: number) {
    const trace = traces.get(provider.page)!;
    if (!trace.paused[index]) {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          if (trace.paused[index]) {
            trace.session.off(trace.startedBy, done);
            trace.session.off("close", closed);
            resolve();
          }
        };
        const closed = () =>
          reject(new Error("The request trace closed before the request paused"));
        trace.session.on(trace.startedBy, done);
        trace.session.once("close", closed);
      });
    }
    return { requestId: trace.paused[index]?.networkId, pausedCount: trace.paused.length };
  },
  async waitForRequestCancellation({ provider }: Context, requestId: string) {
    const trace = traces.get(provider.page)!;
    if (!trace.failed.some((event) => event.requestId === requestId && event.canceled)) {
      await new Promise<void>((resolve, reject) => {
        const done = (event: { requestId: string; canceled?: boolean }) => {
          if (event.requestId === requestId && event.canceled) {
            trace.session.off("Network.loadingFailed", done);
            trace.session.off("close", closed);
            resolve();
          }
        };
        const closed = () => reject(new Error("The request trace closed before cancellation"));
        trace.session.on("Network.loadingFailed", done);
        trace.session.once("close", closed);
      });
    }
    return trace.paused.length;
  },
  async traceArchive({ provider }: Context, base64Image: string, infoRange: string) {
    const session = await provider.context.newCDPSession(provider.page);
    const trace: ArchiveTrace = { session, failed: [] };
    archiveTraces.set(provider.page, trace);
    const image = Buffer.from(base64Image, "base64");
    session.on("Target.attachedToTarget", ({ sessionId }) => {
      void session
        .send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id: 1, method: "Network.enable" }),
        })
        .catch(() => undefined);
    });
    session.on("Target.receivedMessageFromTarget", ({ message }) => {
      const parsed = JSON.parse(message) as { method?: string; params?: unknown };
      if (parsed.method === "Network.loadingFailed") trace.failed.push(parsed.params);
    });
    session.on("Fetch.requestPaused", (event) => {
      const range = event.request.headers.Range ?? event.request.headers.range ?? "";
      if (range === infoRange) {
        if (event.networkId !== undefined) trace.heldNetworkId = event.networkId;
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return;
      const start = match[1] ? Number(match[1]) : image.length - Number(match[2]);
      const end = match[1] && match[2] ? Number(match[2]) : image.length - 1;
      const slice = image.subarray(start, end + 1);
      void session
        .send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: 206,
          responseHeaders: [
            { name: "Content-Range", value: `bytes ${start}-${end}/${image.length}` },
            { name: "Content-Length", value: String(slice.length) },
          ],
          body: slice.toString("base64"),
        })
        .catch(() => undefined);
    });
    await session.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: false,
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/split-demo.dmg" }] });
  },
  readArchiveTrace({ provider }: Context) {
    const trace = archiveTraces.get(provider.page)!;
    return { heldNetworkId: trace.heldNetworkId, failed: trace.failed.splice(0) };
  },
  async stopTracingArchive({ provider }: Context) {
    const trace = archiveTraces.get(provider.page);
    if (!trace) return;
    archiveTraces.delete(provider.page);
    await trace.session.send("Fetch.disable");
    await trace.session.send("Target.setAutoAttach", {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: false,
    });
    await trace.session.detach();
  },
  async stopTracingRequests({ provider }: Context) {
    const trace = traces.get(provider.page);
    if (!trace) return;
    traces.delete(provider.page);
    await trace.session.send("Fetch.disable");
    await trace.session.send("Network.disable");
    await trace.session.detach();
  },
} satisfies Record<string, BrowserCommand<Context>>;

declare module "@rstest/browser" {
  interface BrowserCommands extends InferBrowserCommands<typeof browserCommands> {}
}
