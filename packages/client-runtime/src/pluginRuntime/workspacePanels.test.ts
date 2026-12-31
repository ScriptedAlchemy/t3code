import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@rstest/core";

import {
  closeWorkspacePanel,
  createWorkspacePanelStore,
  decodeWorkspacePanels,
  EMPTY_WORKSPACE_PANELS,
  encodeWorkspacePanels,
  forgetWorkspacePanelProject,
  openWorkspacePanel,
  reopenClosedWorkspacePanel,
  visibleWorkspacePanels,
  WORKSPACE_PANEL_CLOSED_LIMIT,
  WORKSPACE_PANEL_OPEN_LIMIT,
  WORKSPACE_PANEL_PROJECT_LIMIT,
  workspacePanelProjectKey,
  type WorkspacePanelState,
} from "./workspacePanels.ts";

const key = (environment: string, project: string) =>
  workspacePanelProjectKey(environment as EnvironmentId, project as ProjectId);
const alpha = key("local", "alpha");
const beta = key("local", "beta");
const panel = (id: string) => ({ id, title: id });
const agents = panel("tracedecay/workspace/agents");
const follow = panel("t3/follow/pane");
const notes = panel("example/notes/pane");
const served = [agents, follow, notes];

const openAll = (state: WorkspacePanelState, project: string, ids: ReadonlyArray<string>) =>
  ids.reduce((next, id) => openWorkspacePanel(next, project, id), state);
const view = (state: WorkspacePanelState, project: string, available = served) => {
  const visible = visibleWorkspacePanels(state, project, available);
  return {
    tabs: visible.tabs.map(({ id }) => id),
    active: visible.active?.id ?? null,
    canReopen: visible.canReopen,
  };
};

describe("mobile workspace panels", () => {
  it("switches between open panels without reopening them", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id]);
    expect(view(state, alpha)).toEqual({
      tabs: [agents.id, follow.id],
      active: follow.id,
      canReopen: false,
    });
    state = openWorkspacePanel(state, alpha, agents.id);
    expect(view(state, alpha)).toEqual({
      tabs: [agents.id, follow.id],
      active: agents.id,
      canReopen: false,
    });
  });

  it("keeps each project's panels apart, and the same project on another environment apart", () => {
    const remoteAlpha = key("remote", "alpha");
    let state = openWorkspacePanel(EMPTY_WORKSPACE_PANELS, alpha, agents.id);
    state = openWorkspacePanel(state, beta, follow.id);
    state = openWorkspacePanel(state, remoteAlpha, notes.id);
    expect(view(state, alpha).tabs).toEqual([agents.id]);
    expect(view(state, beta).tabs).toEqual([follow.id]);
    expect(view(state, remoteAlpha).tabs).toEqual([notes.id]);
    state = closeWorkspacePanel(state, beta, follow.id);
    expect(view(state, alpha)).toEqual({ tabs: [agents.id], active: agents.id, canReopen: false });
    expect(view(state, beta)).toEqual({ tabs: [], active: null, canReopen: true });
  });

  it("shows the next panel after closing the showing one, or the previous when it was last", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id, notes.id]);
    state = openWorkspacePanel(state, alpha, follow.id);
    state = closeWorkspacePanel(state, alpha, follow.id);
    expect(view(state, alpha).active).toBe(notes.id);
    state = closeWorkspacePanel(state, alpha, notes.id);
    expect(view(state, alpha).active).toBe(agents.id);
    state = closeWorkspacePanel(state, alpha, agents.id);
    expect(view(state, alpha)).toEqual({ tabs: [], active: null, canReopen: true });
  });

  it("keeps the showing panel when another one closes, and ignores closing one that is not open", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id]);
    state = closeWorkspacePanel(state, alpha, agents.id);
    expect(view(state, alpha).active).toBe(follow.id);
    expect(closeWorkspacePanel(state, alpha, notes.id)).toBe(state);
    expect(closeWorkspacePanel(state, beta, follow.id)).toBe(state);
  });

  it("reopens the most recently closed panel the environment still serves", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id, notes.id]);
    state = closeWorkspacePanel(state, alpha, agents.id);
    state = closeWorkspacePanel(state, alpha, notes.id);
    const withoutNotes = [agents, follow];
    expect(view(state, alpha, withoutNotes).canReopen).toBe(true);
    const reopened = reopenClosedWorkspacePanel(state, alpha, withoutNotes);
    expect(reopened.panelId).toBe(agents.id);
    expect(view(reopened.state, alpha)).toEqual({
      tabs: [follow.id, agents.id],
      active: agents.id,
      canReopen: true,
    });
    const none = reopenClosedWorkspacePanel(reopened.state, alpha, [follow]);
    expect(none).toEqual({ state: reopened.state, panelId: null });
  });

  it("keeps a panel whose plugin is briefly not served and shows it again when it returns", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id, notes.id]);
    state = openWorkspacePanel(state, alpha, follow.id);
    expect(view(state, alpha, [agents, notes])).toEqual({
      tabs: [agents.id, notes.id],
      active: notes.id,
      canReopen: false,
    });
    expect(view(state, alpha, [agents]).active).toBe(agents.id);
    expect(view(state, alpha, []).active).toBeNull();
    expect(view(state, alpha).active).toBe(follow.id);
  });

  it("restores every project's panels after the app restarts", () => {
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, [agents.id, follow.id]);
    state = openWorkspacePanel(state, alpha, agents.id);
    state = openWorkspacePanel(state, beta, notes.id);
    state = closeWorkspacePanel(state, beta, notes.id);
    const restored = decodeWorkspacePanels(encodeWorkspacePanels(state));
    expect(restored).toEqual(state);
    expect(view(restored, alpha)).toEqual({
      tabs: [agents.id, follow.id],
      active: agents.id,
      canReopen: false,
    });
    expect(view(restored, beta).canReopen).toBe(true);
  });

  it("restores nothing from unreadable or foreign data, and repairs inconsistent saved panels", () => {
    for (const raw of [null, undefined, "", "{", "[]", '{"version":2,"projects":[]}']) {
      expect(decodeWorkspacePanels(raw)).toEqual(EMPTY_WORKSPACE_PANELS);
    }
    expect(decodeWorkspacePanels("x".repeat(600 * 1024))).toEqual(EMPTY_WORKSPACE_PANELS);
    const repaired = decodeWorkspacePanels(
      JSON.stringify({
        version: 1,
        projects: [
          {
            key: alpha,
            open: [agents.id, agents.id, follow.id],
            active: notes.id,
            closed: [follow.id],
          },
          { key: alpha, open: [notes.id], active: notes.id, closed: [] },
          { key: beta, open: [], active: null, closed: [] },
        ],
      }),
    );
    expect(repaired).toEqual({
      version: 1,
      projects: [{ key: alpha, open: [agents.id, follow.id], active: agents.id, closed: [] }],
    });
  });

  it("bounds what it remembers", () => {
    const ids = Array.from({ length: WORKSPACE_PANEL_OPEN_LIMIT + 4 }, (_, i) => `p/${i}`);
    let state = openAll(EMPTY_WORKSPACE_PANELS, alpha, ids);
    state = openWorkspacePanel(state, alpha, ids[ids.length - 1]!);
    const [project] = state.projects;
    expect(project!.open).toHaveLength(WORKSPACE_PANEL_OPEN_LIMIT);
    expect(project!.active).toBe(ids[ids.length - 1]);
    for (const id of ids) state = closeWorkspacePanel(state, alpha, id);
    expect(state.projects[0]!.closed).toHaveLength(WORKSPACE_PANEL_CLOSED_LIMIT);
    for (let i = 0; i < WORKSPACE_PANEL_PROJECT_LIMIT + 5; i++) {
      state = openWorkspacePanel(state, key("local", `project-${i}`), agents.id);
    }
    expect(state.projects).toHaveLength(WORKSPACE_PANEL_PROJECT_LIMIT);
    expect(state.projects[0]!.key).toBe(
      key("local", `project-${WORKSPACE_PANEL_PROJECT_LIMIT + 4}`),
    );
    expect(state.projects.some((project) => project.key === alpha)).toBe(false);
  });

  it("forgets a removed project", () => {
    let state = openWorkspacePanel(EMPTY_WORKSPACE_PANELS, alpha, agents.id);
    state = openWorkspacePanel(state, beta, follow.id);
    state = forgetWorkspacePanelProject(state, alpha);
    expect(state.projects.map((project) => project.key)).toEqual([beta]);
    expect(forgetWorkspacePanelProject(state, alpha)).toBe(state);
  });
});

describe("workspace panel store", () => {
  it("restores what it saved, survives storage that fails, and tells screens about each change", () => {
    const saved = new Map<string, string>();
    const storage = {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => void saved.set(k, v),
    };
    const store = createWorkspacePanelStore(storage);
    let changes = 0;
    store.subscribe(() => changes++);
    store.open(alpha, agents.id);
    store.open(alpha, follow.id);
    store.close(alpha, follow.id);
    store.close(alpha, follow.id);
    expect(changes).toBe(3);
    const restored = createWorkspacePanelStore(storage);
    expect(view(restored.getSnapshot(), alpha)).toEqual({
      tabs: [agents.id],
      active: agents.id,
      canReopen: true,
    });
    expect(restored.reopen(alpha, served)).toBe(follow.id);
    const broken = createWorkspacePanelStore({
      getItem: () => {
        throw new Error("locked");
      },
      setItem: () => {
        throw new Error("locked");
      },
    });
    broken.open(alpha, agents.id);
    expect(view(broken.getSnapshot(), alpha).active).toBe(agents.id);
  });
});
