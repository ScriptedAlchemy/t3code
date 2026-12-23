import type { BrowserContext, CDPSession, Page } from "playwright";

export type RealTabAction =
  /** Loads modules of the app and puts their exports on `window.app`. */
  | { readonly type: "open"; readonly modules: ReadonlyArray<string> }
  /** What the browser's "Duplicate tab" does: a copy with the same session storage. */
  | { readonly type: "duplicate"; readonly from: string }
  /** Runs the body of an async function there, with `app` and `arg`. */
  | { readonly type: "run"; readonly body: string; readonly arg?: unknown }
  | { readonly type: "reload" | "freeze" | "wake" | "kill" | "close" };

interface Tab {
  readonly page: Page;
  readonly modules: ReadonlyArray<string>;
  cdp?: CDPSession;
}
const tabs = new Map<string, Tab>();

const load = (page: Page, modules: ReadonlyArray<string>) =>
  page.evaluate(async (paths) => {
    const loaded = await Promise.all(paths.map((path) => import(/* @vite-ignore */ path)));
    Object.assign(window, { app: Object.assign({}, ...loaded) });
  }, modules);

const session = async (context: BrowserContext, tab: Tab) =>
  (tab.cdp ??= await context.newCDPSession(tab.page));

/** A browser command: another page of the same context has its own process and storage events. */
export async function realTab(
  { context, page: testPage }: { readonly context: BrowserContext; readonly page: Page },
  name: string,
  action: RealTabAction,
): Promise<unknown> {
  if (action.type === "open") {
    const page = await context.newPage();
    // An empty document on the test server's origin, which also serves the app's modules.
    await page.route("**/real-tab.html", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Tab</p>" }),
    );
    await page.goto(new URL("/real-tab.html", testPage.url()).href);
    tabs.set(name, { page, modules: action.modules });
    await load(page, action.modules);
    return undefined;
  }
  if (action.type === "duplicate") {
    const { page: from, modules } = tabs.get(action.from)!;
    const stored = await from.evaluate(() => Object.entries(sessionStorage));
    await realTab({ context, page: testPage }, name, { type: "open", modules: [] });
    const { page } = tabs.get(name)!;
    await page.evaluate((entries) => {
      for (const [key, value] of entries) sessionStorage.setItem(key!, value!);
    }, stored);
    tabs.set(name, { page, modules });
    await load(page, modules);
    return undefined;
  }
  const tab = tabs.get(name)!;
  switch (action.type) {
    case "run":
      return tab.page.evaluate(
        ([body, arg]) =>
          new Function("app", "arg", `return (async () => {${body as string}})()`)(
            (window as unknown as { app: unknown }).app,
            arg,
          ) as Promise<unknown>,
        [action.body, action.arg] as const,
      );
    case "reload":
      await tab.page.reload();
      await load(tab.page, tab.modules);
      return undefined;
    case "freeze":
    case "wake": {
      const cdp = await session(context, tab);
      const state = action.type === "freeze" ? "frozen" : "active";
      await cdp.send("Page.setWebLifecycleState", { state });
      return undefined;
    }
    case "kill": {
      const cdp = await session(context, tab);
      // The renderer dies without running anything, and never answers.
      void cdp.send("Page.crash").catch(() => undefined);
      await tab.page.waitForEvent("crash");
      await tab.page.close();
      tabs.delete(name);
      return undefined;
    }
    case "close":
      await tab.page.close({ runBeforeUnload: false });
      tabs.delete(name);
      return undefined;
  }
}
