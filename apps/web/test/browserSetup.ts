import { beforeEach, expect, rs } from "@rstest/core";
import * as domMatchers from "@testing-library/jest-dom/matchers";
import type { TestingLibraryMatchers } from "@testing-library/jest-dom/matchers";
import { commands, Locator, page } from "@rstest/browser";

declare module "@rstest/core" {
  interface Matchers<T> extends TestingLibraryMatchers<unknown, T> {}
}

expect.extend(domMatchers);

// Upstream's Vitest matches locator strings exactly unless a query passes `exact: false`. Rstest
// has no such setting and inherits Playwright's case-insensitive substring match. `page` binds its
// queries when it loads, so patching the prototype alone would miss it.
type LocatorQuery = (
  this: unknown,
  value: string | RegExp,
  options?: { readonly exact?: boolean },
) => Locator;
for (const target of [page, Locator.prototype]) {
  for (const method of [
    "getByRole",
    "getByText",
    "getByLabel",
    "getByPlaceholder",
    "getByAltText",
    "getByTitle",
  ] as const) {
    const query = target[method] as LocatorQuery;
    const exactQuery: LocatorQuery = function (value, options) {
      return query.call(this, value, { ...options, exact: options?.exact ?? true });
    };
    Object.assign(target, { [method]: exactQuery });
  }
}

// `expect.poll` gets its limit from rstack.browser.ts, but `rs.waitFor` has no such setting and
// gives up after one second. First loads of workers and lazy viewers take longer on a busy CI machine.
const waitFor = rs.waitFor;
rs.waitFor = (callback, options) =>
  waitFor(callback, {
    timeout: 14_000,
    ...(typeof options === "number" ? { timeout: options } : options),
  });

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, say, or a cached server config) would seed this file's stores when they load.
// Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();
await Promise.all(
  (await indexedDB.databases()).map(
    ({ name }) =>
      new Promise<void>((resolve, reject) => {
        if (name === undefined) return resolve();
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  ),
);

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// The app initializes GT at startup; components using its hooks need the same here.
await import("../src/i18n/initializeI18n");
