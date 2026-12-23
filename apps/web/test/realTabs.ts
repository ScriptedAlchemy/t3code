import type { BrowserContext, CDPSession, Page } from "playwright";

import { realTabBundle, realTabPage } from "./realTabFixture";

export type RealTabAction =
  | { readonly type: "open" }
  /** What the browser's "Duplicate tab" does: a copy with the same session storage. */
  | { readonly type: "duplicate"; readonly from: string }
  /** Runs the body of an async function there, with `app` and `arg`. */
  | { readonly type: "run"; readonly body: string; readonly arg?: unknown }
  | { readonly type: "reload" | "freeze" | "wake" | "kill" | "close" };

interface Tab {
  readonly page: Page;
  cdp?: CDPSession;
}
const tabs = new Map<string, Tab>();

const load = async (page: Page) => {
  const errors: Error[] = [];
  const record = (error: Error) => errors.push(error);
  page.on("pageerror", record);
  try {
    await page.addScriptTag({ url: new URL(realTabBundle, page.url()).href });
    if (!(await page.evaluate(() => "app" in window))) {
      throw new Error(
        `The draft tab bundle did not initialize: ${errors[0]?.message ?? "no script error"}`,
      );
    }
  } finally {
    page.off("pageerror", record);
  }
};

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
    // Playwright routing disables the HTTP cache for every module the tab imports.
    await page.goto(new URL(realTabPage, testPage.url()).href);
    tabs.set(name, { page });
    await load(page);
    return undefined;
  }
  if (action.type === "duplicate") {
    const { page: from } = tabs.get(action.from)!;
    const stored = await from.evaluate(() => Object.entries(sessionStorage));
    const page = await context.newPage();
    await page.goto(new URL(realTabPage, testPage.url()).href);
    await page.evaluate((entries) => {
      for (const [key, value] of entries) sessionStorage.setItem(key!, value!);
    }, stored);
    tabs.set(name, { page });
    await load(page);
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
      await load(tab.page);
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
