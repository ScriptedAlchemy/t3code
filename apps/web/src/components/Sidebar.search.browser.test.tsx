import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { asLocator, pressKeys } from "../../test/browserActions";
import { expect, it, rs } from "@rstest/core";
import { commands, page } from "@rstest/browser";

import "~/index.css";

import * as earlyDesktopStart from "~/earlyDesktopStart";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

import { within } from "@testing-library/dom";

rs.mock("~/earlyDesktopStart", { spy: true });
rs.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    rs.requireActual<typeof import("../../../../packages/client-runtime/src/connection/driver.ts")>(
      "../../../../packages/client-runtime/src/connection/driver.ts",
    ),
    rs.requireActual<typeof import("../../test/fakeEnvironment")>("../../test/fakeEnvironment"),
    rs.requireActual<typeof import("effect/Layer")>("effect/Layer"),
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(
  history: ReadonlyArray<string> = [],
  options?: Parameters<typeof installFakeEnvironment>[1],
) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second], options));
  stack.use(
    rs
      .spyOn(earlyDesktopStart, "resolveRootAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${second.id}`));
  await rs.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router: screen.router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("listbox", { name: "Recent searches" }),
    clearHistory: screen.getByRole("button", { name: "Clear search history" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
    threads: screen.getByTestId("sidebar-row-card"),
  };
}

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results, clearSearch, threads } = await openSearchApp();
  await using _app = app;
  await asLocator(search).fill("search-");
  await expect.element(results.getByRole("option")).toHaveCount(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await rs.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveCount(2);

  // The mounted second row moves up, and a click on it must use its new place and query.
  await asLocator(search).fill("search-second");
  await expect.element(results.getByRole("option")).toHaveCount(1);
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await rs.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  expect(useSearchQueryHistoryStore.getState().queries[0]).toBe("search-second");

  await clearSearch.click();
  await expect.element(search).toHaveValue("");
  await expect.element(threads).toHaveCount(2);
});

it("finds threads by the project group's name their rows show", async () => {
  const repositoryIdentity = {
    canonicalKey: "github.com/acme/render",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/render.git",
    },
    name: "render",
    displayName: "acme/render",
  };
  // A group takes the repository's name only once it holds a second copy.
  const { app, search, results } = await openSearchApp([], {
    repositoryIdentity,
    extraProjects: [
      { id: ProjectId.make("project-render-copy"), title: "render-copy", repositoryIdentity },
    ],
  });
  await using _app = app;
  await asLocator(search).fill("acme");
  await expect.element(results.getByRole("option")).toHaveCount(2);
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch, clearHistory, threads } = await openSearchApp([
    "search-",
  ]);
  await using _app = app;
  await expect.element(recent).not.toBeAttached();

  // Tabbing through the empty field leaves the threads in the Tab order.
  await page.getByRole("combobox", { name: "Projects" }).focus();
  await pressKeys("{Shift>}{Tab}{/Shift}");
  await expect.element(search).toBeFocused();
  await expect.element(threads).toHaveCount(2);
  await pressKeys("{Tab}{Tab}{Tab}");
  await expect.element(threads.first()).toBeFocused();

  await search.click();
  const saved = recent.getByRole("option", { name: "search-", exact: true });
  await expect.element(saved).toBeVisible();
  await asLocator(search).fill("no matching thread");
  await pressKeys("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(threads).toHaveCount(2);
  await search.click();
  await expect.element(recent.getByRole("option", { name: "no matching thread" })).toBeVisible();
  await saved.click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toBeFocused();
  await expect.element(results.getByRole("option")).toHaveCount(2);
  await clearSearch.click();
  await expect.element(threads).toHaveCount(2);
  await pressKeys("{ArrowDown}");
  await expect.element(saved).toHaveCount(1);
  await pressKeys("{Enter}");
  await expect.element(search).toHaveValue("search-");
  await asLocator(search).fill("s");
  await pressKeys("{Backspace}");
  await expect.element(search).toHaveValue("");
  await expect.element(threads).toHaveCount(2);
  await search.click();
  await expect.element(saved).toBeVisible();
  await pressKeys("{Escape}");
  await expect.element(recent).not.toBeAttached();
  await search.click();
  await clearHistory.click();
  await expect.element(search).toBeFocused();
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeAttached();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent, clearHistory } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await asLocator(search).fill("current tab");
  await pressKeys("{Escape}");
  await search.click();
  await expect.element(recent.getByRole("option", { name: "other tab" })).toBeVisible();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeAttached();

  const setItem = Storage.prototype.setItem;
  using _quota = rs.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await asLocator(search).fill("search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await rs.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await asLocator(search).fill("session only");
  await pressKeys("{Escape}");
  await expect.element(search).toHaveValue("");
  await search.click();
  await expect.element(recent.getByRole("option", { name: "search-" })).toBeVisible();
  await expect.element(recent.getByRole("option", { name: "session only" })).toBeVisible();
  await clearHistory.click();
  await expect.element(recent).not.toBeAttached();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  const touch = async (enabled: boolean) => {
    await commands.sendCdp("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const { app } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = within(document.body).getByRole("combobox", {
    name: "Projects",
  });
  const newThread = within(document.body).getByRole("button", {
    name: "New thread",
  });
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});
