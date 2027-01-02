import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView, PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { cloneElement } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import type { PullRequestCodeViewProps } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { installUiComposition } from "~/federation/uiComposition";

import "~/index.css";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

const diffAtoms = await rs.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const filePatch = (path: string, addition = "after()") =>
    [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,6 +1,6 @@",
      "-before()",
      `+${addition}`,
      " one()",
      " two()",
      " three()",
      " four()",
      " five()",
      "",
    ].join("\n");
  const firstPage: PullRequestDiffResult = {
    patch: filePatch("a.ts"),
    truncated: false,
    nextCursor: null,
  };
  const pagedDiffAtom = Atom.family((shortPages: boolean) => {
    const pages: Record<string, PullRequestDiffResult> = {
      first: {
        patch: Array.from({ length: shortPages ? 2 : 40 }, (_, index) =>
          filePatch(index === 1 ? "early-1.test.ts" : `early-${index}.ts`),
        ).join(""),
        truncated: true,
        nextCursor: "page-2",
      },
      "page-2": {
        patch: (shortPages ? filePatch("late.ts") : "") + filePatch("late.test.ts"),
        truncated: false,
        nextCursor: null,
      },
    };
    return Atom.family((cursor: string) => Atom.make(AsyncResult.success(pages[cursor]!)));
  });
  return {
    // An environment query whose refetch returns equal content hands back the previous value
    // itself, so a refresh publishes a new result around the very same page.
    diffAtom: Atom.make(() => AsyncResult.success(firstPage)),
    whitespaceOnlyDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.ts", "  before()") }),
    ),
    onlyTestFilesDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.test.ts") }),
    ),
    leadingSpaceDiffAtom: Atom.make(
      AsyncResult.success({
        ...firstPage,
        patch: [" note.txt", "note.txt"]
          .map((path) =>
            [
              `diff --git a/${path} b/${path}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${path}`,
              "@@ -0,0 +1 @@",
              `+Added ${JSON.stringify(path)}`,
              "",
            ].join("\n"),
          )
          .join(""),
      }),
    ),
    testFileDiffAtom: Atom.make(() =>
      AsyncResult.success({
        patch:
          filePatch("early-0.ts").replace(" one()", "-one()\n+  one()") +
          filePatch("early-1.test.ts", "testOnly()") +
          filePatch("early-2.generated.ts") +
          (mocks.refreshed ? filePatch("early-3.ts") : ""),
        truncated: false,
        nextCursor: null,
      }),
    ),
    pagedDiffAtom,
  };
});
const {
  diffAtom,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  leadingSpaceDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = rs.hoisted(() => ({
  paged: false,
  shortPages: false,
  holdNextPage: false,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
  withLeadingSpaceFile: false,
  refreshed: false,
  diffCommits: [] as Array<string | undefined>,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
  conversationRenders: 0,
  projectCode: false,
  codeQueries: 0,
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

rs.mock(import("~/lib/observeIntersection"), () => {
  const actual = rs.requireActual<typeof import("~/lib/observeIntersection")>(
    "~/lib/observeIntersection",
  );
  return {
    ...actual,
    observeIntersection: (...args: Parameters<typeof actual.observeIntersection>) =>
      mocks.holdNextPage ? () => {} : actual.observeIntersection(...args),
  };
});
rs.mock(import("~/state/use-atom-command"), () => {
  const command = rs.fn();
  return {
    ...rs.requireActual<typeof import("~/state/use-atom-command")>("~/state/use-atom-command"),
    useAtomCommand: (() => command) as never,
  };
});
rs.mock(import("~/components/RelativeTime"), () => ({
  RelativeTime: () => {
    mocks.conversationRenders += 1;
    return null;
  },
}));
rs.mock(import("./usePullRequestFilesViewed"), () => {
  const { useSyncExternalStore } = rs.requireActual<typeof import("react")>("react");
  const subscribe = (listener: () => void) => {
    mocks.viewedListeners.add(listener);
    return () => mocks.viewedListeners.delete(listener);
  };
  return {
    usePullRequestFilesViewed: () => {
      const viewedPaths = useSyncExternalStore(subscribe, () => mocks.viewedPaths);
      return {
        enabled: viewedPaths !== null,
        viewedCount: viewedPaths?.size ?? 0,
        isViewed: (path: string) => viewedPaths?.has(path) === true,
        isStale: () => false,
        setViewed: (path: string, viewed: boolean) => {
          const next = new Set(mocks.viewedPaths);
          if (viewed) next.add(path);
          else next.delete(path);
          deliverViewedPaths(next);
        },
        truncated: false,
        error: null,
        refresh: () => {},
      };
    },
  };
});
rs.mock(import("~/state/pullRequests"), () => {
  const actual = rs.requireActual<typeof import("~/state/pullRequests")>("~/state/pullRequests");
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diff: (({ input }: { input: { cursor?: string; commit?: string } }) => {
        mocks.diffCommits.push(input.commit);
        if (mocks.paged) return pagedDiffAtom(mocks.shortPages)(input.cursor ?? "first");
        if (mocks.onlyTestFiles) return onlyTestFilesDiffAtom;
        if (mocks.whitespaceOnly) return whitespaceOnlyDiffAtom;
        if (mocks.withLeadingSpaceFile) return leadingSpaceDiffAtom;
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});
rs.mock(import("~/state/server"), () => {
  const actual = rs.requireActual<typeof import("~/state/server")>("~/state/server");
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const config = Atom.make({
    environment: { capabilities: { projectCode: true, projectCodeFreshness: true } },
  }) as unknown as ReturnType<typeof actual.serverEnvironment.configValueAtom>;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((id) =>
        mocks.projectCode
          ? config
          : actual.serverEnvironment.configValueAtom(
              id,
            )) as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});
rs.mock(import("~/state/projectCode"), () => {
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const { promise } = rs.requireActual<typeof import("effect/Effect")>("effect/Effect");
  // Like the real family, one input shares an atom that holds its answer after the read.
  const answer = Atom.make(promise(async () => ({ generation: ++mocks.codeQueries }))).pipe(
    Atom.keepAlive,
  );
  const allowed = Atom.make(true);
  return {
    projectCode: { query: Object.assign(() => answer, { permissionAtom: () => allowed }) } as never,
  };
});
import { render } from "../../../test/render";
import PullRequestCodeTab from "./PullRequestCodeTab";

import { pressKeys, requiredElement } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

function setup({ paged }: { paged: boolean }) {
  window.localStorage.removeItem("t3code.diffHideTestFiles");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.paged = paged;
  mocks.shortPages = false;
  mocks.holdNextPage = false;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.withLeadingSpaceFile = false;
  mocks.refreshed = false;
  mocks.diffCommits = [];
  mocks.viewedPaths = null;
  mocks.conversationRenders = 0;
  mocks.projectCode = false;
  mocks.codeQueries = 0;
  mocks.viewedListeners.clear();
  // The tab remembers folds and scroll per pull request for the session; each test starts fresh.
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  return { environmentId, tab: tabIn(environmentId) };
}

const tabIn =
  (environmentId: EnvironmentId) =>
  (
    refreshToken: number,
    revealRequest: { readonly path: string; readonly nonce: number } | null = null,
    revealUrl?: string,
    onRevealSettled?: (url: string) => void,
    reviewThreads?: PullRequestDetailView["reviewThreads"],
  ) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={detail}
      detail={{
        ...detail,
        changedFiles: mocks.paged
          ? mocks.shortPages
            ? 4
            : 41
          : mocks.withLeadingSpaceFile
            ? 2
            : 1,
        capabilities: { ...detail.capabilities, viewedFiles: "host" },
        ...(reviewThreads ? { reviewThreads } : {}),
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      refreshToken={refreshToken}
      revealRequest={revealRequest}
      revealUrl={revealUrl}
      onRevealSettled={onRevealSettled}
    />
  );

it("keeps the diff after a refresh that brings back the same page", async () => {
  const { tab } = setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));

  await expect
    .element(screen.getByText("This pull request has no file changes."))
    .not.toBeAttached();
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("restores saved Viewed folds, follows cleared marks, and allows explicit expansion", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  mocks.viewedPaths = new Set(["a.ts"]);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  await screen.getByRole("button", { name: "Expand diff", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  within(screen.container).getByRole("checkbox", { name: "Viewed" }).focus();
  await pressKeys(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  within(screen.container).getByRole("checkbox", { name: "Viewed" }).focus();
  await pressKeys(" ");
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  deliverViewedPaths(new Set());
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  deliverViewedPaths(new Set(["a.ts"]));
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  // A remount, as after a thread switch, keeps the folds the reader left.
  await screen.rerender(<div />);
  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("leaves another file's conversation alone during a review and still marks Shift ranges", async () => {
  const { tab } = setup({ paged: true });
  mocks.shortPages = true;
  mocks.viewedPaths = new Set();
  const container = document.createElement("div");
  container.className = "flex h-[1000px] w-[900px]";
  const reviewThreads = [
    {
      id: "thread",
      path: "early-0.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, reviewThreads), {
    container,
  });
  const checkboxes = screen.getByRole("checkbox", { name: "Viewed" });
  const expand = screen.getByRole("button", { name: "Expand diff", exact: true });
  const lines = screen.getByText("three()", { exact: true });
  await expect.element(checkboxes.nth(3)).toBeAttached();
  await expand.first().click();
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  // The checkbox is slotted into a shadow root, where Playwright's hit test rejects pointer clicks.
  const click = (index: number, shiftKey = false) =>
    requiredElement(
      within(screen.container).getAllByRole("checkbox", { name: "Viewed" })[index],
    ).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey }));

  mocks.conversationRenders = 0;
  // The first file is open, so this opens the second.
  await expand.first().click();
  await expect.element(lines.nth(1)).toBeVisible();
  click(1);
  await expect.element(checkboxes.nth(1)).toBeChecked();
  await expect.element(lines.nth(1)).not.toBeAttached();
  expect(mocks.conversationRenders).toBe(0);

  click(3, true);
  await expect.element(checkboxes.nth(2)).toBeChecked();
  await expect.element(checkboxes.nth(3)).toBeChecked();
  await expect.element(checkboxes.nth(0)).not.toBeChecked();
});

function pagedContainer() {
  const container = document.createElement("div");
  container.className = "flex h-[500px] w-[900px]";
  return container;
}

function diffHeader(container: HTMLElement, path: string): HTMLElement {
  for (const host of container.querySelectorAll("diffs-container")) {
    const title = host.shadowRoot?.querySelector<HTMLElement>("[data-title] bdi");
    if (title?.textContent === path) return title;
  }
  return within(container).getByText(path);
}

async function expectFileHeaderShown(
  screen: Awaited<ReturnType<typeof render>>,
  container: HTMLElement,
  path: string,
) {
  const header = screen.getByText(path, { exact: true }).first();
  await expect.element(header).toBeAttached();
  await rs.waitFor(() => {
    const bounds = container.querySelector(".diff-render-surface")!.getBoundingClientRect();
    const { top, bottom } = diffHeader(container, path).getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(bounds.top);
    expect(bottom).toBeLessThanOrEqual(bounds.bottom);
  });
}

it("keeps the live review inside a selected layout and revokes its callbacks on return to Default", async () => {
  const { tab, environmentId } = setup({ paged: true });
  mocks.projectCode = true;
  const key = "t3code.pullRequestCodeView";
  window.localStorage.removeItem(key);
  const declaration = {
    localId: "review",
    kind: "pull-request.code-view",
    label: "Custom review",
    order: 0,
  } as const;
  const release = {
    format: 1,
    pluginId: "example/reviewer",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [declaration],
    artifacts: { web: { entry: "/review/mf-manifest.json", expose: "./ui" } },
  } as const;
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const dispose = installUiComposition(registry);
  using _cleanup = {
    [Symbol.dispose]() {
      dispose();
      window.localStorage.removeItem(key);
    },
  };
  const capture = rs.fn<(props: PullRequestCodeViewProps, features: FeatureClient) => void>();
  registry.register(release, {
    uiPlugin: {
      ...release,
      target: "web",
      contributions: [
        {
          ...declaration,
          Component: function CustomReview(props: PullRequestCodeViewProps) {
            // This pull request has no linked thread, and a layout may still ask for the client.
            const features = useFeatureClient();
            return (
              <>
                <button
                  type="button"
                  onClick={() => {
                    capture(props, features);
                    void props.revealLocation("late.test.ts", { side: "right", line: 1 });
                  }}
                >
                  Inspect later file
                </button>
                {props.children}
              </>
            );
          },
        },
      ],
    },
  });
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  const menu = screen.getByRole("button", { name: "Review layout" });
  const inspect = screen.getByRole("button", { name: "Inspect later file" });
  await expect.element(inspect).not.toBeAttached();
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Custom review" }).click();
  await inspect.click();
  await expectFileHeaderShown(screen, container, "late.test.ts");
  const [view, features] = capture.mock.calls[0]!;
  // No thread is linked, so the layout is told the review's project and which of its own plugin's
  // reads are open there: none here, as the environment runs no release of it.
  expect(view.featureContext).toEqual({
    scope: { environmentId, projectId: detail.projectId, threadId: null },
    operations: [],
  });
  expect(view.title).toBe(detail.title);
  expect(view.description).toBe(detail.body);
  // A layout asks the same question again to learn whether the workspace changed.
  const freshness = () =>
    view.queryProjectCode!({ operation: "freshness" }, new AbortController().signal);
  await expect(freshness()).resolves.toEqual({ ok: true, value: { generation: 1 } });
  await expect(freshness()).resolves.toEqual({ ok: true, value: { generation: 2 } });
  expect(
    features.availability(
      release,
      { localId: "query", version: "1", scope: "thread", access: "read" },
      { environmentId: "environment", projectId: detail.projectId, threadId: "unlinked" },
    ),
  ).toEqual({ available: false, code: "unavailable" });
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Default" }).click();
  await expect.element(inspect).not.toBeAttached();
  await expect(view.revealLocation("early-0.ts")).resolves.toEqual({ status: "stale" });
  await expect(view.readRevisionFile("early-0.ts")).resolves.toEqual({ status: "inactive" });
});

it("scrolls to a file asked for as the tab opens", async () => {
  const { tab } = setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an inline draft across whitespace toggles and background refreshes", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    diffIgnoreWhitespace: false,
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable = {
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, inlineComment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex flex-col h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  const header = screen.getByText("early-0.ts", { exact: true }).first();
  await expect.element(header).toBeVisible();
  await screen.locator
    .locator("diffs-container")
    .filter({ hasText: "early-0.ts" })
    .locator('[data-column-number="1"][data-line-type="change-addition"]')
    .first()
    .click();
  const input = () => screen.getByRole("textbox", { name: "Comment on lines early-0.ts:1" });
  await input().fill("Unsent review note");

  for (const name of ["Hide whitespace changes", "Show whitespace changes"]) {
    await screen.getByRole("button", { name }).click();
    await expect.element(input()).toHaveValue("Unsent review note");
  }

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent review note");
});

// An agent's push re-keys every file, which remounts the conversations drawn on their lines.
it("keeps an unsent reply to a review conversation when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, reply: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await input().fill("Unsent reply");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent reply");

  // A reply the user cancelled stays closed through the next refresh.
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  mocks.refreshed = false;
  await screen.rerender(reviewTab(2));
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect.element(input()).not.toBeAttached();
});

it("keeps an unsaved edit to a review comment when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
            canEdit: true,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      edit: { changeRequest: false, comment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Edit comment" });
  await input().fill("Please rename this to total.");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Please rename this to total.");
});

it("keeps an expanded file expanded when remounted, as after a thread switch", async () => {
  const { tab } = setup({ paged: false });
  {
    const container = document.createElement("div");
    container.className = "flex h-[700px] w-[900px]";
    await using screen = await render(tab(0), { container });
    const expand = screen.getByRole("button", { name: "Expand diff", exact: true });
    await expect.element(expand).toHaveAttribute("aria-expanded", "false");
    await expand.click();
    await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  }

  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("comes back at the diff scroll position it left when remounted", async () => {
  const { tab } = setup({ paged: true });
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  {
    await using screen = await render(tab(0), { container: pagedContainer() });
    await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
    surface().scrollTop = 600;
    surface().dispatchEvent(new Event("scroll"));
    await rs.waitFor(() => expect(surface().scrollTop).toBe(600));
  }

  await using screen = await render(tab(0), { container: pagedContainer() });
  await expect.element(screen.getByText(/\.ts$/).first()).toBeAttached();
  await rs.waitFor(() => expect(surface().scrollTop).toBe(600));
});

it("comes back at each commit's own scroll position when switching between loaded commits", async () => {
  const { tab } = setup({ paged: true });
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  const element = tab(0);
  const at = (selectedCommitOid: string | null) =>
    cloneElement(element, {
      selectedCommitOid,
      detail: {
        ...element.props.detail,
        commits: [
          { oid: "abc1234", messageHeadline: "One commit", committedDate: "2026-09-01T00:00:00Z" },
        ],
      },
    });
  const scrollTo = async (scrollTop: number) => {
    surface().scrollTop = scrollTop;
    surface().dispatchEvent(new Event("scroll"));
    await rs.waitFor(() => expect(surface().scrollTop).toBe(scrollTop));
  };
  await using screen = await render(at(null), { container: pagedContainer() });
  await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
  await scrollTo(600);

  await screen.rerender(at("abc1234"));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: One commit" }))
    .toBeVisible();
  await scrollTo(300);

  await screen.rerender(at(null));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  await rs.waitFor(() => expect(surface().scrollTop).toBe(600));

  await screen.rerender(at("abc1234"));
  await rs.waitFor(() => expect(surface().scrollTop).toBe(300));
});

it("refreshes inline review pagination when comment count or cursor changes", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const thread = (commentCount: number, nextCommentsCursor?: string) => [
    {
      id: "thread",
      path: "a.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
      commentCount,
      ...(nextCommentsCursor ? { nextCommentsCursor } : {}),
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, thread(1)), { container });
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2)));
  await expect.element(screen.getByRole("button", { name: "Open · 2 comments" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .not.toBeAttached();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2, "page-2")));
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .toBeVisible();
});

it("places the plus right after the file count while more diff pages remain", async () => {
  const { environmentId } = setup({ paged: true });
  mocks.shortPages = true;
  mocks.holdNextPage = true;
  deliverViewedPaths(new Set(["late.ts"]));
  const partialDetail: PullRequestDetailView = {
    ...detail,
    changedFiles: 0,
    capabilities: { ...detail.capabilities, viewedFiles: "environment" },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={partialDetail}
      detail={partialDetail}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("2+ files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("0+ / 2+", { exact: true })).toBeVisible();
});
