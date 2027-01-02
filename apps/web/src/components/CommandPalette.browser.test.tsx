import { asLocator, pressKeys } from "../../test/browserActions";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { create } from "zustand";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";

import { within } from "@testing-library/dom";

const entities = rs.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: rs.fn(async () => undefined),
  preloadThreadPullRequestsPanel: rs.fn(),
}));
rs.mock("./CommandPalette.logic", { spy: true });
rs.mock("./chat/rightPanelSurfacePreload", () => ({
  ...rs.requireActual<typeof import("./chat/rightPanelSurfacePreload")>(
    "./chat/rightPanelSurfacePreload",
  ),
  preloadThreadPullRequestsPanel: entities.preloadThreadPullRequestsPanel,
}));
rs.mock("../state/server", () => {
  const actual = rs.requireActual<typeof import("../state/server")>("../state/server");
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = rs.requireActual<
    typeof import("@t3tools/shared/keybindings")
  >("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = rs.requireActual<
    typeof import("@t3tools/contracts/keybindings")
  >("@t3tools/contracts/keybindings");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  const refreshPermission = Atom.family((id: EnvironmentId | null) =>
    Atom.make((get) => {
      const granted = () =>
        id !== null && (useGrants.getState()[id]?.includes(AuthOrchestrationReadScope) ?? false);
      get.addFinalizer(useGrants.subscribe(() => get.setSelf(granted())));
      return granted();
    }),
  );
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(jumpBindings),
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: {
        ...actual.serverEnvironment.refreshProviders,
        permissionAtom: refreshPermission,
      },
    },
  };
});
rs.mock("../state/session", () => ({
  ...rs.requireActual<typeof import("../state/session")>("../state/session"),
  useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    useGrants((grants) => id !== null && (grants[id]?.includes(scope) ?? false)),
}));
rs.mock("../hooks/useHandleNewThread", () => {
  const actual = rs.requireActual<typeof import("../hooks/useHandleNewThread")>(
    "../hooks/useHandleNewThread",
  );
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
rs.mock("../state/entities", () => ({
  ...rs.requireActual<typeof import("../state/entities")>("../state/entities"),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("local"), { environment: { capabilities: {} }, settings: {} }]]),
}));

const useGrants = create<Record<string, ReadonlyArray<AuthEnvironmentScope>>>(() => ({}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useGrants.setState({}, true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
  entities.preloadThreadPullRequestsPanel.mockClear();
}

function setupThreadWithLinkedPullRequest() {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        source: "manual",
        linkedAt: "2026-03-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  setup({ threads: [thread], activeThread: thread });
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = rs.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await page.getByPlaceholder("Search...").fill("li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeAttached();
    await expect.element(page.getByRole("option", { name: /lima/ })).toContainText("Ctrl1");
    await pressKeys("{Control>}1{/Control}");

    await rs.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = within(document.body).getByRole("combobox") as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await pressKeys("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await pressKeys("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it("preloads the linked items panel when hover after typing highlights its row", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await asLocator(page.getByRole("combobox")).fill("linked");
    const option = page.getByRole("option", { name: /Show linked items/ });
    await option.hover();

    await expect.element(option).toHaveAttribute("data-highlighted");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("highlights the first row after typing, and one ArrowDown reaches and preloads the second", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await asLocator(page.getByRole("combobox")).fill("stack");
    const rows = page.getByRole("option");
    await expect.element(rows.nth(1)).toContainText("Show linked items");
    await expect.element(rows.first()).toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).not.toHaveBeenCalled();
    await pressKeys("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = rs.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    for (let move = 0; move < 15; move++) await pressKeys("{ArrowDown}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await pressKeys("{Enter}");
    await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it("offers Restart agent session only while the thread's own environment grants it", async () => {
    const full = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("remote"),
      runningSubagentCount: 1,
    });
    setup({ threads: [thread], activeThread: thread });
    useGrants.setState({ local: full, remote: full });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "agent" });
    const restart = page.getByRole("option", { name: "Restart agent session" });
    const subagents = page.getByRole("option", { name: /Show subagents/ });
    await expect.element(restart).toBeVisible();
    await expect.element(subagents).toBeVisible();

    for (const remote of [[], [AuthOrchestrationReadScope], [AuthOrchestrationOperateScope]]) {
      await act(() => useGrants.setState({ remote }));
      await expect.element(restart).not.toBeAttached();
      await expect.element(subagents).toBeVisible();

      await act(() => useGrants.setState({ local: [], remote: full }));
      await expect.element(restart).toBeVisible();
      await act(() => useGrants.setState({ local: full }));
    }
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = within(document.body).getByRole("option", {
      name: hover ?? /New thread in server/,
    });

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = within(document.body).getByRole("combobox") as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeAttached();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });

  it.each([
    ["MacIntel", "Meta"],
    ["Linux x86_64", "Control"],
  ])(
    "%s copy prefers selected search text over the highlighted thread",
    async (platform, modifier) => {
      using _platform = rs.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      // Its linked PR must not replace the thread the user picked.
      setupThreadWithLinkedPullRequest();
      const others = makeSearchableThreads(2);
      const picked = { ...entities.threads[0]!, title: "alpha linked" };
      entities.threads = [...others, picked];
      entities.activeThread = others[0];
      using write = rs.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      openCommandPalette({ query: "alpha" });
      const linked = page.getByRole("option", { name: /alpha linked/ });
      await linked.hover();
      await expect.element(linked).toHaveAttribute("data-active");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      const input = within(document.body).getByRole("combobox") as HTMLInputElement;

      input.setSelectionRange(1, 1);
      await pressKeys("{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}");
      await expect.element(page.getByText("Copy thread", { exact: true })).not.toBeAttached();
      const copy = new KeyboardEvent("keydown", {
        key: "c",
        metaKey: modifier === "Meta",
        ctrlKey: modifier === "Control",
        bubbles: true,
        cancelable: true,
      });
      expect(input.dispatchEvent(copy)).toBe(true);
      expect(window.getSelection()?.toString()).toBe("lph");
      expect(write).not.toHaveBeenCalled();
      expect(useCommandPaletteStore.getState().open).toBe(true);

      await pressKeys("{ArrowRight}");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      await pressKeys(`{${modifier}>}c{/${modifier}}`);
      await rs.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const copied = await write.mock.calls[0]![0][0]!.getType("text/plain");
      expect(await copied.text()).toContain(`/local/${picked.id}`);
      expect(useCommandPaletteStore.getState().open).toBe(false);
    },
  );
});
