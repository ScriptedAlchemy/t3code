import {
  WS_METHODS,
  SourceControlProviderKind,
  type PullRequestDetailView,
  type PluginOperationInput,
  type ServerConfig,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";
import selection from "../../../packages/plugin-pr-lens/examples/selection.json";
import PullRequestCodeTab from "~/components/pullRequest/PullRequestCodeTab";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    reviewFixture: () => Promise<{
      plugin: NonNullable<ServerConfig["featurePlugins"]>[number];
      head: string;
      text: string;
      scope: { environmentId: string; projectId: string; threadId: string };
      workspaceRoot: string;
    }>;
    saveEdit: () => Promise<void>;
    reviewRead: (input: PluginOperationInput) => Promise<unknown>;
  }
}

vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const diff = vi.hoisted(() => ({ patch: "" }));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const patch = Atom.make(() =>
    AsyncResult.success({ patch: diff.patch, truncated: false, nextCursor: null }),
  );
  return {
    ...actual,
    pullRequestEnvironment: { ...actual.pullRequestEnvironment, diff: (() => patch) as never },
  };
});

it("opens an installed index match in the host review and refuses a stale selection", async () => {
  const { plugin, head, text, scope, workspaceRoot } = await commands.reviewFixture();
  const path = "src/defs.ts";
  const reference = {
    projectId: PROJECT_ID,
    host: "github.com",
    repository: "example/fixture",
    number: 7,
  };
  const url = "https://github.com/example/fixture/pull/7";
  const link = {
    ...reference,
    url,
    source: "manual",
    linkedAt: "2026-09-09T00:00:00Z",
    snapshot: null,
    stack: null,
  } as const;
  const owner = { ...threadWithHistory(scope.threadId, 1), pullRequests: [link] };
  expect(scope).toEqual({
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: owner.id,
  });
  const [signature, body, ...rest] = text.trimEnd().split("\n");
  diff.patch = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,4 +1,4 @@",
    " " + signature,
    '-  return "old";',
    "+" + body,
    ...rest.map((line) => " " + line),
    "",
  ].join("\n");
  const detail: PullRequestDetailView = {
    provider: SourceControlProviderKind.make("github"),
    projectTitle: "Project",
    title: "Test pull request",
    body: "",
    ...reference,
    url,
    workspaceRoot,
    headSha: head,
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
      revisionFileRead: true,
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
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: installed.dispose };
  expect(installed.registry.getSnapshot().pullRequestCodeViews[0]?.id).toBe(
    "community/pr-lens/diagrams",
  );
  using _environment = installFakeEnvironment([owner], { featurePlugins: [plugin] });
  const operations: string[] = [];
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    operations.push((input.input as { operation: string }).operation);
    return Effect.promise(() => commands.reviewRead(input));
  });
  const revision = vi.fn((input: unknown) => {
    expect(input).toEqual({ ...reference, commit: head, path });
    return Effect.succeed({ text });
  });
  using _revision = answerRpc(WS_METHODS.pullRequestsReadRevisionFile, revision);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[1000px]";
  await using screen = await render(
    <AppAtomRegistryProvider>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={ENVIRONMENT_ID}
        reference={reference}
        threadRef={{ environmentId: ENVIRONMENT_ID, threadId: owner.id }}
        detail={detail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </AppAtomRegistryProvider>,
    { container },
  );
  await screen.getByRole("button", { name: "Review layout" }).click();
  await page.getByRole("menuitemradio", { name: "PR Lens" }).click();
  const workspace = screen.getByRole("dialog", { name: "PR Lens workspace" });
  await expect.element(workspace.getByText("Partial static index")).toBeVisible();
  await expect.element(workspace.getByRole("button", { name: "Changed symbols" })).toBeVisible();
  expect(operations).toContain("affected");
  expect(revision).toHaveBeenCalled();
  await workspace
    .getByRole("main")
    .getByRole("button", { name: /Explore greet in/ })
    .first()
    .click();
  const explorer = workspace.getByRole("region", { name: "Code explorer" });
  await expect.element(explorer).toHaveAttribute("aria-busy", "false");
  const open = workspace.getByRole("button", { name: "Open diff" });
  await open.click();
  const back = workspace.getByRole("button", { name: "Back to map" });
  await expect.element(back).toHaveFocus();
  await vi.waitFor(() => {
    const shadow = screen.container.querySelector("diffs-container")?.shadowRoot;
    expect(shadow?.querySelector('[data-line="1"][data-selected-line]')?.textContent).toContain(
      signature,
    );
    expect(
      shadow?.querySelector('[data-line="2"][data-line-type="change-addition"]')?.textContent,
    ).toContain(body);
  });
  await back.click();
  await expect.element(open).toHaveFocus();
  await expect.element(workspace.getByRole("heading", { name: "greet", level: 3 })).toBeVisible();
  await workspace.getByRole("tab", { name: "Source", exact: true }).click();
  await expect.element(workspace.getByText(/Indexed source matches this review/)).toBeVisible();
  await commands.saveEdit();
  await open.click();
  await expect.element(workspace.getByText(/workspace index changed or is stale/)).toBeVisible();
  await expect.element(back).not.toBeInTheDocument();
  await expect.element(workspace.getByLabelText("Review source preview")).not.toBeInTheDocument();
  operations.length = 0;
  await workspace.getByRole("button", { name: "File overview" }).click();
  const separate = workspace.getByRole("main").getByRole("button", { name: /separate function/ });
  await expect.element(separate).toBeVisible();
  expect(operations).not.toContain("affected");
  await expect
    .element(workspace.getByRole("button", { name: "Changed symbols" }))
    .not.toBeInTheDocument();
  await separate.click();
  await expect.element(explorer).toHaveAttribute("aria-busy", "false");
  await open.click();
  await expect.element(back).toHaveFocus();
  await expect
    .element(workspace.getByText(/Its indexed lines could not be verified/))
    .toBeInTheDocument();
  await vi.waitFor(() => {
    const shadow = screen.container.querySelector("diffs-container")?.shadowRoot;
    expect(
      shadow?.querySelector('[data-line="2"][data-line-type="change-addition"]')?.textContent,
    ).toContain(body);
    expect(shadow?.querySelector("[data-selected-line]")).toBeNull();
  });
  await back.click();
  await expect.element(open).toHaveFocus();
  await expect
    .element(workspace.getByRole("heading", { name: "separate", level: 3 }))
    .toBeVisible();
});
