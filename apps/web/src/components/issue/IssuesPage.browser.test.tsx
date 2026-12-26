import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, rs } from "@rstest/core";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = rs.hoisted(() => ({
  navigate: rs.fn(),
  loadPage:
    rs.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  detailReads: [] as Array<string>,
  search: null as Record<string, string> | null,
  listError: null as string | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

rs.mock(import("@tanstack/react-router"), () => ({
  ...rs.requireActual<typeof import("@tanstack/react-router")>("@tanstack/react-router"),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
rs.mock(import("~/state/server"), () => {
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  return {
    ...rs.requireActual<typeof import("~/state/server")>("~/state/server"),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
rs.mock(import("~/state/environments"), () => ({
  ...rs.requireActual<typeof import("~/state/environments")>("~/state/environments"),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
rs.mock(import("~/state/entities"), () => ({
  ...rs.requireActual<typeof import("~/state/entities")>("~/state/entities"),
  useProjects: () => [],
}));
rs.mock(import("~/state/issues"), () => {
  const actual = rs.requireActual<typeof import("~/state/issues")>("~/state/issues");
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: ((target: Parameters<typeof actual.issueEnvironment.detail>[0]) => {
        state.detailReads.push(JSON.stringify(target));
        return actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      error: state.listError,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
      assigneeSearch: [],
    }),
  };
});
rs.mock(import("~/state/use-atom-command"), () => {
  const { useAtomCommand } = rs.requireActual<typeof import("~/state/use-atom-command")>(
    "~/state/use-atom-command",
  );
  const { issueEnvironment } = rs.requireActual<typeof import("~/state/issues")>("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

import { within } from "@testing-library/dom";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  state.search = null;
  state.listError = null;
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

describe("IssuesPage selection", () => {
  it("names issues, not pull requests, when the issue list cannot load", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    state.listError = "The server could not be reached.";
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("Could not load issues")).toBeVisible();
    expect(screen.container.textContent).not.toContain("pull requests");
    expect(
      screen.container.querySelector('[data-slot="empty-media"] svg.lucide-circle-dot'),
    ).not.toBeNull();
  });

  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() =>
      (
        within(screen.container).getByRole("button", {
          name: /Selected issue/,
        }) as HTMLButtonElement
      ).click(),
    );
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });

  it("copies the open issue link on Cmd/Ctrl+Shift+C with feedback", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const writeText = rs.fn().mockResolvedValue(undefined);
    using _clipboard = rs.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    using _platform = rs.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await act(() =>
      (
        within(screen.container).getByRole("button", {
          name: /Selected issue/,
        }) as HTMLButtonElement
      ).click(),
    );

    await act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(writeText).toHaveBeenCalledWith("https://github.com/owner/repo/issues/7");
  });
});
