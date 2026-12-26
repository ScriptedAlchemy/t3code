import { expect, it, rs } from "@rstest/core";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { deriveLogicalProjectKeyFromSettings } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginContextRecord } from "@t3tools/contracts/composerContext";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { usePullRequestDraftThread } from "./usePullRequestDraftThread";

const decodePluginContext = Schema.decodeSync(PluginContextRecord);

it.each(["block", "retain"] as const)(
  "puts a prepared worktree only on a draft that can change project: %s",
  async (scopePolicy) => {
    const previous = useComposerDraftStore.getState();
    using _restore = { [Symbol.dispose]: () => useComposerDraftStore.setState(previous, true) };
    const environmentId = EnvironmentId.make("environment-a");
    const oldProjectRef = { environmentId, projectId: ProjectId.make("project-a") };
    const project: EnvironmentProject = {
      id: ProjectId.make("project-b"),
      environmentId,
      title: "Project B",
      workspaceRoot: "/project-b",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    };
    const projectGroupingSettings = {
      sidebarProjectGroupingMode: "repository" as const,
      sidebarProjectGroupingOverrides: {},
    };
    const logicalProjectKey = deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
    const draftId = DraftId.make(`draft-${scopePolicy}`);
    const threadId = ThreadId.make(`thread-${scopePolicy}`);
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId(logicalProjectKey, oldProjectRef, draftId, {
      threadId,
      branch: "old-branch",
      worktreePath: "/project-a/old-worktree",
      envMode: "worktree",
    });
    store.setPrompt(draftId, "Review [Build](t3-context://v1/plugin/build)");
    const record = decodePluginContext({
      version: 1,
      kind: "plugin",
      contextId: "build",
      pluginId: "example/build",
      codecId: "excerpt",
      schemaVersion: 1,
      required: true,
      scope: { ...oldProjectRef, threadId },
      scopePolicy,
      label: "Build",
      sources: [{ sourceId: "build", sourceRevision: "r1" }],
      payload: { lines: ["done"] },
    });
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [draftId]: { ...state.draftsByThreadKey[draftId]!, extensionContexts: [record] },
      },
    }));
    const sessionBefore = store.getDraftSession(draftId);
    const draftBefore = store.getComposerDraft(draftId);

    let prepared: ReturnType<typeof usePullRequestDraftThread> | undefined;
    function Probe() {
      prepared = usePullRequestDraftThread({
        routeKind: "draft",
        draftId,
        settings: DEFAULT_UNIFIED_SETTINGS,
        projectGroupingSettings,
        activeProject: project,
        activeThreadKey: draftId,
        isServerThread: false,
        canCheckoutPullRequestIntoThread: true,
      });
      return null;
    }
    const initial = `/draft/${draftId}`;
    await using screen = await render(<Probe />, { router: initial });
    await act(() =>
      prepared!.handlePreparedPullRequestThreadStable({
        branch: "pr-branch",
        worktreePath: "/project-b/pr-worktree",
        pullRequestUrl: "https://github.com/example/build/pull/1",
      }),
    );

    const opened = store.getDraftSessionByLogicalProjectKey(logicalProjectKey);
    expect(opened).toMatchObject({
      projectId: project.id,
      branch: "pr-branch",
      worktreePath: "/project-b/pr-worktree",
    });
    if (scopePolicy === "retain") {
      expect(opened?.draftId).toBe(draftId);
      expect(screen.router?.state.location.pathname).toBe(initial);
      return;
    }
    expect(opened?.draftId).not.toBe(draftId);
    expect(store.getDraftSession(draftId)).toBe(sessionBefore);
    expect(store.getComposerDraft(draftId)).toBe(draftBefore);
    await rs.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/draft/${opened?.draftId}`),
    );
  },
);
