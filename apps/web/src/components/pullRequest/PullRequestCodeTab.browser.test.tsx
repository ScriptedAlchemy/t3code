import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
  type PullRequestDiffResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { PullRequestCodeViewProps, UiPlugin } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { installUiComposition } from "~/federation/uiComposition";
import "~/index.css";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { setAppearanceMode } from "../../hooks/useTheme";

const diffAtoms = await vi.hoisted(async () => {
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
  const renameHeader = (oldPath: string, newPath: string) =>
    [
      `diff --git a/${oldPath} b/${newPath}`,
      "similarity index 85%",
      `rename from ${oldPath}`,
      `rename to ${newPath}`,
      "index 1111111..2222222 100644",
      `--- a/${oldPath}`,
      `+++ b/${newPath}`,
    ].join("\n");
  const renameHunk = [
    "@@ -1,6 +1,6 @@",
    "-before()",
    "+after()",
    " one()",
    " two()",
    " three()",
    " four()",
    " five()",
    "",
  ].join("\n");
  // A renamed file: the left side keeps the old path's lines, the right the new path's.
  const renamePatch = renameHeader("src/old-name.ts", "src/new-name.ts") + "\n" + renameHunk;
  // A rename with no content change carries no hunks, so it has no line to select.
  const pureRenamePatch =
    renameHeader("src/moved.ts", "src/renamed.ts").replace("85%", "100%") + "\n";
  // A swap: each file's old path is the other's current path. Each keeps a distinct
  // removed line so a test can tell which file a path landed on.
  const swappedRenamePatch =
    renameHeader("src/a.ts", "src/b.ts") +
    "\n" +
    renameHunk.replace("-before()", "-removedFromA()") +
    renameHeader("src/b.ts", "src/a.ts") +
    "\n" +
    renameHunk.replace("-before()", "-removedFromB()");
  // Two files renamed away from the same old path: which one a bare old path means is unclear.
  const ambiguousRenamePatch =
    renameHeader("src/shared.ts", "src/first.ts") +
    "\n" +
    renameHunk +
    renameHeader("src/shared.ts", "src/second.ts") +
    "\n" +
    renameHunk;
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
  // A renamed test file on a later page, so a reveal must page forward and pass the filter.
  const pagedRenameDiffAtom = Atom.family((cursor: string) =>
    Atom.make(
      AsyncResult.success(
        cursor === "first"
          ? {
              patch: filePatch("early-0.ts") + filePatch("early-1.test.ts"),
              truncated: true,
              nextCursor: "page-2",
            }
          : {
              patch: renameHeader("src/old.test.ts", "src/new.test.ts") + "\n" + renameHunk,
              truncated: false,
              nextCursor: null,
            },
      ),
    ),
  );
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
    renameDiffAtom: Atom.make(AsyncResult.success({ ...firstPage, patch: renamePatch })),
    pureRenameDiffAtom: Atom.make(AsyncResult.success({ ...firstPage, patch: pureRenamePatch })),
    ambiguousRenameDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: ambiguousRenamePatch }),
    ),
    swappedRenameDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: swappedRenamePatch }),
    ),
    pagedRenameDiffAtom,
    // A renamed file whose hunks the host withheld: the page carries only its header and stats,
    // keyed by the current path, and the per-file read returns the patch.
    withheldRenameDiffAtom: Atom.family((path: string | undefined) =>
      Atom.make(
        AsyncResult.success(
          path === undefined
            ? {
                patch: renameHeader("src/old-name.ts", "src/new-name.ts") + "\n",
                truncated: true,
                nextCursor: null,
                omittedFileStats: [{ path: "src/new-name.ts", additions: 1, deletions: 1 }],
                withheldFilesReadable: true,
              }
            : {
                patch: renameHeader("src/old-name.ts", "src/new-name.ts") + "\n" + renameHunk,
                truncated: false,
                nextCursor: null,
              },
        ),
      ),
    ),
    testFileDiffAtom: Atom.make(() =>
      AsyncResult.success({
        patch:
          filePatch("early-0.ts") +
          filePatch("early-1.test.ts", "testOnly()") +
          filePatch("early-2.generated.ts") +
          (mocks.refreshed ? filePatch("early-3.ts") : ""),
        truncated: false,
        nextCursor: null,
      }),
    ),
    deferredDiffPage: Atom.make<AsyncResult.AsyncResult<PullRequestDiffResult, Error>>(
      AsyncResult.initial(true),
    ),
    pagedDiffAtom,
  };
});
const {
  diffAtom,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  renameDiffAtom,
  pureRenameDiffAtom,
  ambiguousRenameDiffAtom,
  swappedRenameDiffAtom,
  pagedRenameDiffAtom,
  withheldRenameDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  paged: false,
  shortPages: false,
  deferPage: false,
  withTestFile: false,
  onlyTestFiles: false,
  renamed: false,
  pureRename: false,
  ambiguousRename: false,
  swappedRename: false,
  pagedRename: false,
  withheldRename: false,
  withheldReads: [] as string[],
  whitespaceOnly: false,
  refreshed: false,
  diffCommits: [] as Array<string | undefined>,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));
vi.mock(import("./usePullRequestFilesViewed"), async () => {
  const { useSyncExternalStore } = await import("react");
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
        knownViewed: (path: string) => (viewedPaths === null ? null : viewedPaths.has(path)),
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
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diff: (({ input }: { input: { cursor?: string; commit?: string; path?: string } }) => {
        mocks.diffCommits.push(input.commit);
        if (mocks.withheldRename) {
          if (input.path !== undefined) mocks.withheldReads.push(input.path);
          return withheldRenameDiffAtom(input.path);
        }
        if (mocks.deferPage && input.cursor === "page-2") return diffAtoms.deferredDiffPage;
        if (mocks.paged) return pagedDiffAtom(mocks.shortPages)(input.cursor ?? "first");
        if (mocks.onlyTestFiles) return onlyTestFilesDiffAtom;
        if (mocks.renamed) return renameDiffAtom;
        if (mocks.pureRename) return pureRenameDiffAtom;
        if (mocks.ambiguousRename) return ambiguousRenameDiffAtom;
        if (mocks.swappedRename) return swappedRenameDiffAtom;
        if (mocks.pagedRename) return pagedRenameDiffAtom(input.cursor ?? "first");
        if (mocks.whitespaceOnly) return whitespaceOnlyDiffAtom;
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});

import { WorkerPoolManager } from "@pierre/diffs/worker";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, render, stubGlobal } from "../../../test/render";
import PullRequestCodeTab from "./PullRequestCodeTab";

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
  checks: [{ name: "Build", status: "success", description: null, url: null }],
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
  mocks.deferPage = false;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.renamed = false;
  mocks.pureRename = false;
  mocks.ambiguousRename = false;
  mocks.swappedRename = false;
  mocks.pagedRename = false;
  mocks.withheldRename = false;
  mocks.withheldReads = [];
  mocks.whitespaceOnly = false;
  mocks.refreshed = false;
  mocks.diffCommits = [];
  mocks.viewedPaths = null;
  mocks.viewedListeners.clear();
}

function setupCodeViewPreference(selectedView?: string): Disposable {
  const key = "t3code.pullRequestCodeView";
  const previous = window.localStorage.getItem(key);
  if (selectedView === undefined) window.localStorage.removeItem(key);
  else window.localStorage.setItem(key, JSON.stringify(selectedView));
  return {
    [Symbol.dispose]() {
      if (previous === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, previous);
    },
  };
}

const codeViewRelease: UiPluginRelease = {
  format: 1,
  pluginId: "reviewer/layouts",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "compact", kind: "pull-request.code-view", label: "Compact review", order: 0 },
  ],
  artifacts: { web: { entry: "/plugins/reviewer/layouts/mf-manifest.json", expose: "./ui" } },
};

function CompactReviewView({
  headChecks,
  files,
  onRevealFile,
  children,
}: PullRequestCodeViewProps) {
  return (
    <section aria-label="Compact review layout" className="flex min-h-0 flex-1 flex-col">
      {headChecks?.map((check) => (
        <div key={check.name}>{`${check.name}: ${check.status}`}</div>
      ))}
      {files.map((file) => (
        <button
          key={file.path}
          type="button"
          onClick={() => onRevealFile(file.path, { side: "right", line: 1 })}
        >
          {`Reviewing ${file.path} +${file.additions} -${file.deletions}`}
        </button>
      ))}
      {children}
    </section>
  );
}

function registerCodeView(
  registry: ReturnType<typeof createComposerUiRegistry>,
  Component: ComponentType<PullRequestCodeViewProps> = CompactReviewView,
) {
  registry.register(codeViewRelease, {
    uiPlugin: {
      pluginId: codeViewRelease.pluginId,
      releaseId: codeViewRelease.releaseId,
      hostApiVersion: codeViewRelease.hostApiVersion,
      target: "web",
      contributions: [{ localId: "compact", kind: "pull-request.code-view", Component }],
    } satisfies UiPlugin,
  });
}

function setupCodeViewRegistry() {
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release: codeViewRelease }],
  });
  return { registry, [Symbol.dispose]: installUiComposition(registry) };
}

const tab = (
  refreshToken: number,
  revealRequest: { readonly path: string; readonly nonce: number } | null = null,
  revealUrl?: string,
  onRevealSettled?: (url: string) => void,
  headSha?: string,
) => (
  <PullRequestCodeTab
    scrollerRef={() => {}}
    environmentId={EnvironmentId.make("environment")}
    reference={detail}
    detail={{
      ...detail,
      ...(headSha === undefined ? {} : { headSha }),
      changedFiles: mocks.paged ? (mocks.shortPages ? 4 : 41) : 1,
      capabilities: { ...detail.capabilities, viewedFiles: "host" },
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
  setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));

  await expect
    .element(screen.getByText("This pull request has no file changes."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("opts into a review layout, restores the choice, and switches back to Default", async () => {
  setup({ paged: false });
  using _preference = setupCodeViewPreference();
  using composition = setupCodeViewRegistry();
  registerCodeView(composition.registry);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  const layoutButton = screen.getByRole("button", { name: "Review layout" });
  const compactLayout = screen.getByRole("region", { name: "Compact review layout" });
  const defaultOption = page.getByRole("menuitemradio", { name: "Default" });
  const compactOption = page.getByRole("menuitemradio", { name: "Compact review" });

  await expect.element(screen.getByRole("button", { name: "Expand diff" })).toBeVisible();
  await expect.element(compactLayout).not.toBeInTheDocument();
  await layoutButton.click();
  await expect.element(defaultOption).toHaveAttribute("aria-checked", "true");
  await compactOption.click();

  await expect.element(compactLayout.getByText("Build: success")).toBeVisible();
  await compactLayout.getByRole("button", { name: "Reviewing a.ts +1 -1" }).click();
  await expect.element(compactLayout.getByRole("button", { name: "Collapse diff" })).toBeVisible();
  await vi.waitFor(() =>
    expect(
      compactLayout
        .element()
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector(
          '[data-column-number="1"][data-line-type="change-addition"][data-selected-line]',
        ),
    ).toBeInstanceOf(HTMLElement),
  );

  await screen.rerender(null);
  await screen.rerender(tab(1));
  await expect.element(compactLayout).toBeVisible();
  await layoutButton.click();
  await expect.element(compactOption).toHaveAttribute("aria-checked", "true");
  await defaultOption.click();

  await expect.element(compactLayout).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand diff" }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

it("falls back to the live diff when a selected review view throws", async () => {
  setup({ paged: false });
  using _preference = setupCodeViewPreference();
  using composition = setupCodeViewRegistry();
  registerCodeView(composition.registry, () => {
    throw new Error("broken review view");
  });
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review layout" }).click();
  await page.getByRole("menuitemradio", { name: "Compact review" }).click();

  await expect
    .element(screen.getByRole("button", { name: "Review layout" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand diff" }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

it("uses the default diff while a saved review view is unavailable, then restores it", async () => {
  setup({ paged: false });
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  composition.registry.markUnavailable(codeViewRelease.pluginId, new Error("plugin did not load"));
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Expand diff" }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Review layout" }))
    .not.toBeInTheDocument();

  await act(() => registerCodeView(composition.registry));
  const compactLayout = screen.getByRole("region", { name: "Compact review layout" });
  await expect.element(compactLayout.getByText("three()", { exact: true })).toBeVisible();
});

it("can show test files again from the narrow Code tab empty state", async () => {
  setup({ paged: false });
  mocks.onlyTestFiles = true;
  const container = document.createElement("div");
  container.className = "h-[700px] w-[429px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files", exact: true }).click();

  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Show test files", exact: true }).click();
  await expect.element(screen.getByText("a.test.ts", { exact: true }).first()).toBeVisible();
});

it("restores saved Viewed folds, follows cleared marks, and allows explicit expansion", async () => {
  setup({ paged: false });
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
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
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

  await screen.rerender(<div />);
  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

// regression: #13279 a Viewed answer that lands after a link reveals a file must not fold it
it("keeps a revealed file open when its Viewed mark loads afterwards", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  mocks.viewedPaths = new Set();
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0, { path: "a.ts", nonce: 1 }), { container });
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  deliverViewedPaths(new Set(["a.ts"]));
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();

  await expect
    .element(screen.getByRole("button", { name: "Collapse diff" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
});

function pagedContainer() {
  const container = document.createElement("div");
  container.className = "flex h-[500px] w-[900px]";
  return container;
}

async function expectFileHeaderShown(
  screen: Awaited<ReturnType<typeof render>>,
  container: HTMLElement,
  path: string,
) {
  const header = screen.getByText(path, { exact: true }).first();
  await expect.element(header).toBeInTheDocument();
  await vi.waitFor(() => {
    const bounds = container.querySelector(".diff-render-surface")!.getBoundingClientRect();
    const { top, bottom } = header.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(bounds.top);
    expect(bottom).toBeLessThanOrEqual(bounds.bottom);
  });
}

function disableAutomaticPaging() {
  return stubGlobal(
    "IntersectionObserver",
    class extends IntersectionObserver {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(options?.rootMargin === "240px" ? () => {} : callback, options);
      }
    },
  );
}

type RevealLocation = PullRequestCodeViewProps["revealLocation"];

function registerRevealView(
  registry: ReturnType<typeof createComposerUiRegistry>,
  captureReveal: (reveal: RevealLocation) => void,
) {
  registerCodeView(registry, ({ revealLocation, children }) => (
    <section className="flex min-h-0 flex-1 flex-col">
      <button type="button" onClick={() => captureReveal(revealLocation)}>
        Review map
      </button>
      {children}
    </section>
  ));
}

it("reveals a filtered deletion on a later page and reports unresolved targets", async () => {
  setup({ paged: true });
  using _filter = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
    },
  };
  using _paging = disableAutomaticPaging();
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files", exact: true }).click();
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  await act(() => {
    result = reveal("late.test.ts", { side: "left", line: 1 });
  });

  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "late.test.ts");
  await expect
    .element(screen.getByRole("button", { name: "Hide test files", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  const header = screen.getByText("late.test.ts", { exact: true }).first();
  await vi.waitFor(() => {
    const root = header.element().getRootNode() as ShadowRoot;
    expect(
      root.querySelector(
        '[data-column-number="1"][data-line-type="change-deletion"][data-selected-line]',
      ),
    ).toBeInstanceOf(HTMLElement);
  });
  await expect
    .element(screen.getByText("early-1.test.ts", { exact: true }))
    .not.toBeInTheDocument();

  await act(() => {
    result = reveal("late.test.ts", { side: "right", line: 100 });
  });
  await expect(result).resolves.toEqual({ status: "invalid-line" });
  await act(() => {
    result = reveal("missing.ts");
  });
  await expect(result).resolves.toEqual({ status: "unavailable" });
});

it("reveals a renamed file by its old path on the left side and its new path on the right", async () => {
  setup({ paged: false });
  mocks.renamed = true;
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  // The old path names the left side: the deleted line is selected exactly.
  await act(() => {
    result = reveal("src/old-name.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/new-name.ts");
  const header = screen.getByText("src/new-name.ts", { exact: true }).first();
  await vi.waitFor(() => {
    const root = header.element().getRootNode() as ShadowRoot;
    expect(
      root.querySelector(
        '[data-column-number="1"][data-line-type="change-deletion"][data-selected-line]',
      ),
    ).toBeInstanceOf(HTMLElement);
  });

  // The new path names the right side.
  await act(() => {
    result = reveal("src/new-name.ts", { side: "right", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await vi.waitFor(() => {
    const root = header.element().getRootNode() as ShadowRoot;
    expect(
      root.querySelector(
        '[data-column-number="1"][data-line-type="change-addition"][data-selected-line]',
      ),
    ).toBeInstanceOf(HTMLElement);
  });
  // The old path has no right side, and a line outside the hunks is invalid on either path.
  await act(() => {
    result = reveal("src/old-name.ts", { side: "right", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "invalid-line" });
  await act(() => {
    result = reveal("src/old-name.ts", { side: "left", line: 100 });
  });
  await expect(result).resolves.toEqual({ status: "invalid-line" });

  // A graph whose base revision is unverified names files only; the old path still opens the file.
  await act(() => {
    result = reveal("src/old-name.ts");
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/new-name.ts");
});

it("opens a rename with no content change by its old path, which has no line to select", async () => {
  setup({ paged: false });
  mocks.pureRename = true;
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  await act(() => {
    result = reveal("src/moved.ts");
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/renamed.ts");
  await act(() => {
    result = reveal("src/moved.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "unavailable" });
});

it("never guesses between files that share an old path", async () => {
  setup({ paged: false });
  mocks.ambiguousRename = true;
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  await act(() => {
    result = reveal("src/shared.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "unavailable" });
  // Each current path still names its own file.
  await act(() => {
    result = reveal("src/second.ts", { side: "right", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/second.ts");
});

it("resolves a path that is one file's old name and another's current name to the current one", async () => {
  setup({ paged: false });
  mocks.swappedRename = true;
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  // `src/b.ts` is now the file that was `src/a.ts`; its left side holds that file's removal.
  await act(() => {
    result = reveal("src/b.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/b.ts");
  await vi.waitFor(async () => {
    const roots = screen
      .getByText("src/b.ts", { exact: true })
      .elements()
      .map((node) => node.getRootNode() as ShadowRoot);
    const selected = roots.flatMap((root) =>
      [...root.querySelectorAll("[data-selected-line]")].map((node) => node.textContent),
    );
    expect(selected.join("|")).toContain("removedFromA()");
  });
});

it("pages forward to a renamed test file asked for by its old path and keeps it past the filter", async () => {
  setup({ paged: false });
  mocks.pagedRename = true;
  using _filter = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
    },
  };
  using _paging = disableAutomaticPaging();
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files", exact: true }).click();
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  await act(() => {
    result = reveal("src/old.test.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  await expectFileHeaderShown(screen, container, "src/new.test.ts");
  await expect
    .element(screen.getByRole("button", { name: "Hide test files", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  // The filter still hides the other test file; only the revealed one is kept.
  await expect
    .element(screen.getByText("early-1.test.ts", { exact: true }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => {
    const root = screen
      .getByText("src/new.test.ts", { exact: true })
      .first()
      .element()
      .getRootNode() as ShadowRoot;
    expect(
      root.querySelector(
        '[data-column-number="1"][data-line-type="change-deletion"][data-selected-line]',
      ),
    ).toBeInstanceOf(HTMLElement);
  });
});

it("loads a withheld renamed file by its current path when asked for by its old path", async () => {
  setup({ paged: false });
  mocks.withheldRename = true;
  using _preference = setupCodeViewPreference("reviewer/layouts/compact");
  using composition = setupCodeViewRegistry();
  const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
  registerRevealView(composition.registry, captureReveal);
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Review map" }).click();
  const [reveal] = captureReveal.mock.calls[0]!;
  let result!: ReturnType<RevealLocation>;

  await act(() => {
    result = reveal("src/old-name.ts", { side: "left", line: 1 });
  });
  await expect(result).resolves.toEqual({ status: "accepted" });
  // The host knows the file only by the path it has now, never by the old one.
  expect(mocks.withheldReads.length).toBeGreaterThan(0);
  expect(new Set(mocks.withheldReads)).toEqual(new Set(["src/new-name.ts"]));
  await expectFileHeaderShown(screen, container, "src/new-name.ts");
  await vi.waitFor(() => {
    const root = screen
      .getByText("src/new-name.ts", { exact: true })
      .first()
      .element()
      .getRootNode() as ShadowRoot;
    expect(
      root.querySelector(
        '[data-column-number="1"][data-line-type="change-deletion"][data-selected-line]',
      ),
    ).toBeInstanceOf(HTMLElement);
  });
});

it.each(["page failure", "head change", "plugin removal"] as const)(
  "settles an in-flight plugin reveal after %s",
  async (interruption) => {
    setup({ paged: true });
    mocks.deferPage = true;
    using _paging = disableAutomaticPaging();
    using _preference = setupCodeViewPreference("reviewer/layouts/compact");
    using composition = setupCodeViewRegistry();
    const captureReveal = vi.fn<(reveal: RevealLocation) => void>();
    registerRevealView(composition.registry, captureReveal);
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const view = (headSha?: string) => (
      <RegistryContext value={registry}>
        {tab(0, null, undefined, undefined, headSha)}
      </RegistryContext>
    );
    await using screen = await render(view(), { container: pagedContainer() });
    await screen.getByRole("button", { name: "Review map" }).click();
    const [reveal] = captureReveal.mock.calls[0]!;
    let result!: ReturnType<RevealLocation>;
    await act(() => {
      result = reveal("late.test.ts");
    });

    if (interruption === "page failure") {
      await act(() =>
        registry.set(
          diffAtoms.deferredDiffPage,
          AsyncResult.failure(Cause.fail(new Error("Page failed"))),
        ),
      );
      await expect(result).resolves.toEqual({ status: "error" });
    } else {
      if (interruption === "head change") await screen.rerender(view("new-head"));
      else
        await act(() =>
          composition.registry.markUnavailable(codeViewRelease.pluginId, new Error("Disabled")),
        );
      await expect(result).resolves.toEqual({ status: "stale" });
      await expect(reveal("early-0.ts")).resolves.toEqual({ status: "stale" });
    }
  },
);

it("scrolls to a file asked for as the tab opens", async () => {
  setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
});

it("pages forward to a file asked for that is not loaded yet, then scrolls to it", async () => {
  setup({ paged: true });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: true });
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = pagedContainer();
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("early-0.ts", { exact: true }).first()).toBeVisible();
  await screen.getByRole("button", { name: "Hide test files" }).click();

  const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode("late.test.ts")))}R4-R5`;
  const settled = vi.fn();
  await screen.rerender(tab(0, null, url, settled));

  await expectFileHeaderShown(screen, container, "late.test.ts");
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
  // A settled link keeps its test file past the filter, and a later click reveals it again.
  await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }));
  await expectFileHeaderShown(screen, container, "early-0.ts");
  await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }, url, settled));
  await expectFileHeaderShown(screen, container, "late.test.ts");
});

it("keeps a linked test file expanded when a refresh changes the rest of the diff", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: true });
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files" }).click();

  const path = "early-1.test.ts";
  const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode(path)))}`;
  const settled = vi.fn();
  await screen.rerender(tab(0, null, url, settled));
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
  await screen.rerender(tab(0));
  const testLine = screen.getByText("testOnly()", { exact: true });
  await expect.element(testLine).toBeVisible();

  mocks.refreshed = true;
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(testLine).toBeVisible();
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an unfinished inline comment when a background refresh changes another file", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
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
      environmentId={EnvironmentId.make("environment")}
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
  const header = screen.getByText("early-0.ts", { exact: true }).first();
  await expect.element(header).toBeVisible();
  const root = header.element().getRootNode() as ShadowRoot;
  await userEvent.click(root.querySelector<HTMLElement>('[data-column-number="1"]')!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines early-0.ts:1" });
  await input().fill("Unsent review note");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent review note");
});

// regression: a source file's fold was keyed by the whole patch's hash, so any refresh dropped it
it("keeps a source file expanded when a background refresh changes another file", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  // Its own registry, so the refreshed patch an earlier test cached is not the starting diff.
  const backgroundTab = (backgroundRefreshToken: number) => (
    <RegistryProvider>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={detail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        backgroundRefreshToken={backgroundRefreshToken}
      />
    </RegistryProvider>
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(backgroundTab(0), { container });
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  const diffToggle = async (path: string) => {
    const header = screen.getByText(path, { exact: true }).first();
    await expect.element(header).toBeVisible();
    const { host } = header.element().getRootNode() as ShadowRoot;
    return page.elementLocator(host).getByRole("button", { name: /^(Expand|Collapse) diff$/ });
  };
  const toggle = await diffToggle("early-0.ts");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");

  mocks.refreshed = true;
  await screen.rerender(backgroundTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(await diffToggle("early-0.ts")).toHaveAttribute("aria-expanded", "true");
});

// Two short pages of a source and a test file each; the next page loads only through the file tree.
async function renderShortPages(stack: AsyncDisposableStack) {
  setup({ paged: true });
  mocks.shortPages = true;
  mocks.viewedPaths = new Set(["late.ts"]);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  stack.defer(() => {
    window.localStorage.removeItem("t3code.diffHideTestFiles");
    window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  });
  stack.use(disableAutomaticPaging());
  const container = document.createElement("div");
  container.className = "h-[1000px] w-[900px]";
  const screen = stack.use(await render(tab(0), { container }));
  const loadNextPage = async () => {
    await screen.getByRole("button", { name: "Show file tree", exact: true }).click();
    const loadMore = screen.getByRole("button", { name: "Load more files", exact: true });
    await loadMore.click();
    await expect.element(loadMore).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file tree", exact: true }).click();
  };
  // The later page sits at the bottom of the list, which grows as expanded files render.
  const diffToggle = async (path: string) => {
    const scroller = container.querySelector(".diff-render-surface")!;
    const header = await vi.waitFor(() => {
      scroller.scrollTop = scroller.scrollHeight;
      return screen.getByText(path, { exact: true }).element();
    });
    const { host } = header.getRootNode() as ShadowRoot;
    return page.elementLocator(host).getByRole("button", { name: /^(Expand|Collapse) diff$/ });
  };
  const filter = screen.getByRole("button", { name: "Hide test files" });
  return { screen, loadNextPage, diffToggle, filter };
}

it("keeps a later test file folded by hand through a refresh and bulk toggles while hidden", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen, loadNextPage, diffToggle, filter } = await renderShortPages(stack);
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  await loadNextPage();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  const lateTest = await diffToggle("late.test.ts");
  await lateTest.click();
  await expect.element(lateTest).toHaveAttribute("aria-expanded", "false");
  await filter.click();
  await expect.element(screen.getByText("1 / 2", { exact: true })).toBeVisible();

  // A refresh drops the loaded later page, so the bulk toggles below run without it.
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Collapse all files", exact: true }).click();
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await loadNextPage();
  await filter.click();

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(await diffToggle("late.test.ts")).toHaveAttribute("aria-expanded", "false");
});

it("never requests the diff of a selected commit the pull request no longer has", async () => {
  setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  // The timeline can open a commit that a force-push removed from the pull request.
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        commits: [
          {
            oid: "kept",
            messageHeadline: "Kept commit",
            committedDate: "2026-09-01T00:00:00Z",
          },
        ],
      }}
      selectedCommitOid="gone"
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  expect(mocks.diffCommits).not.toContain("gone");
});

it("answers a commit's diff link only once that commit's diff is shown", async () => {
  setup({ paged: true });
  mocks.viewedPaths = new Set(["early-0.ts", "late.test.ts"]);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const oid = "c".repeat(40);
  const withCommit = {
    ...detail,
    changedFiles: 70,
    capabilities: { ...detail.capabilities, viewedFiles: "host" as const },
    commits: [
      {
        oid,
        messageHeadline: "Linked commit",
        committedDate: "2026-09-01T00:00:00Z",
        changedFiles: 41,
      },
    ],
  };
  const url = `${detail.url}/commits/${oid}#diff-${bytesToHex(sha256(new TextEncoder().encode("early-0.ts")))}R2`;
  const settled = vi.fn();
  const scoped = (selectedCommitOid: string | null, revealUrl?: string) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={withCommit}
      selectedCommitOid={selectedCommitOid}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      revealUrl={revealUrl}
      onRevealSettled={settled}
    />
  );
  await using screen = await render(scoped(null), { container });
  await expect.element(screen.getByText("70 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2 / 70", { exact: true })).toBeVisible();

  // The panel selects the link's commit after this tab has already seen the link.
  await screen.rerender(scoped(null, url));
  expect(settled).not.toHaveBeenCalled();
  await screen.rerender(scoped(oid, url));
  await expect.element(screen.getByText("41 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1+ / 41", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
});

it("hides a resolved conversation behind avatars on its line until they are clicked", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const comment = {
    author: { login: "reviewer", name: null, avatarUrl: null },
    body: "Rename this.",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
  };
  const withThread = (isResolved: boolean, oldSideToo = false) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved,
            isOutdated: false,
            comments: [{ id: "comment", ...comment }],
          },
          ...(oldSideToo
            ? [
                {
                  id: "old-side",
                  path: "a.ts",
                  line: 3,
                  side: "left" as const,
                  isResolved: true,
                  isOutdated: false,
                  comments: [{ id: "old-side-comment", ...comment }],
                },
              ]
            : []),
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(withThread(true), { container });
  const marker = screen.getByRole("button", { name: "Resolved conversation", exact: true });
  const card = (state: string) => screen.getByRole("button", { name: `${state} · 1 comment` });
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });

  await expect.element(marker).toHaveAttribute("aria-expanded", "false");
  await expect.element(card("Resolved")).not.toBeInTheDocument();

  await marker.click();
  await expect.element(marker).toHaveAttribute("aria-expanded", "true");
  await expect.element(card("Resolved")).toHaveAttribute("aria-expanded", "true");
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  // Hidden conversations stay mounted, so the unsent reply is still there.
  await marker.click();
  await expect.element(card("Resolved")).not.toBeInTheDocument();
  await marker.click();
  await expect.element(reply()).toHaveValue("Unsent");
  await marker.click();

  // Seen open and then resolved, it stays until the avatars are clicked.
  await screen.rerender(withThread(false));
  await expect.element(card("Open")).toBeVisible();
  await screen.rerender(withThread(true));
  await expect.element(card("Resolved")).toBeVisible();

  // Stacked view draws a context row once, so both sides' conversations share the avatars.
  await screen.rerender(withThread(true, true));
  await expect
    .element(screen.getByRole("button", { name: "2 resolved conversations" }))
    .toBeVisible();
});

// regression: #37996
it("keeps an unsent reply when the appearance switches between light and dark", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  setAppearanceMode("dark");
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      setAppearanceMode("system");
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [
              {
                id: "comment",
                author: { login: "reviewer", name: null, avatarUrl: null },
                body: "Rename this.",
                createdAt: "2026-09-01T00:00:00Z",
                url: null,
              },
            ],
          },
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  setAppearanceMode("light");

  await expect.element(reply()).toHaveValue("Unsent");
});

it("hands panel focus from the loading diff to the diff once the diff workers start", async () => {
  setup({ paged: false });
  let start = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  using isInitialized = vi
    .spyOn(WorkerPoolManager.prototype, "isInitialized")
    .mockReturnValue(false);
  using initialize = vi.spyOn(WorkerPoolManager.prototype, "initialize").mockReturnValue(started);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  // A conversation off the diff puts a panel where the loading body was, which could reuse its node.
  const withOrphan: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "gone.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
  };
  await using screen = await render(
    <div {...workspaceAreaProps("panel", 4, "Workspace panel")} className="flex flex-1">
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={withOrphan}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </div>,
    { container },
  );
  const focus = createWorkspaceFocusController(document);
  using _focus = { [Symbol.dispose]: focus.dispose };
  await expect.element(screen.getByText("Loading pull request diff...")).toBeVisible();
  expect(focus.focus("panel")).toBe(true);

  isInitialized.mockRestore();
  initialize.mockRestore();
  start();
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(container.querySelector(".diff-render-surface")),
  );
});

it("follows whitespace setting changes until the tab toggle overrides it", async () => {
  setup({ paged: false });
  mocks.whitespaceOnly = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    diffIgnoreWhitespace: true,
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const setIgnoreWhitespace = (diffIgnoreWhitespace: boolean) =>
    act(() => persistClientSettingsPatch({ diffIgnoreWhitespace }, async () => {}));
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  const changedLines = () =>
    container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelectorAll('[data-line][data-line-type="change-addition"]').length ?? 0;

  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  expect(changedLines()).toBe(0);

  await setIgnoreWhitespace(false);
  await expect
    .element(screen.getByRole("button", { name: "Hide whitespace changes" }))
    .toBeVisible();
  await vi.waitFor(() => expect(changedLines()).toBe(1));

  await screen.getByRole("button", { name: "Hide whitespace changes" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  await vi.waitFor(() => expect(changedLines()).toBe(0));

  await setIgnoreWhitespace(true);
  await setIgnoreWhitespace(false);
  await expect
    .element(screen.getByRole("button", { name: "Show whitespace changes" }))
    .toBeVisible();
  expect(changedLines()).toBe(0);
});
