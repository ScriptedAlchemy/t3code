import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import type { PluginRuntimeContribution } from "./contributions.ts";

/**
 * Each project's open, showing and recently closed plugin workspace panels, shared by both mobile
 * clients. A panel whose plugin is not served stays open, so a reloaded plugin returns in place;
 * `visibleWorkspacePanels` decides what can show.
 */

/** Projects remembered; the least recently used one goes first. */
export const WORKSPACE_PANEL_PROJECT_LIMIT = 64;
/** Open panels per project. Opening another closes the oldest that is not showing. */
export const WORKSPACE_PANEL_OPEN_LIMIT = 16;
/** Closed panels per project that can be reopened. */
export const WORKSPACE_PANEL_CLOSED_LIMIT = 10;

const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
const Key = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024));

const ProjectPanels = Schema.Struct({
  key: Key,
  open: Schema.Array(Id),
  active: Schema.NullOr(Id),
  closed: Schema.Array(Id),
});
export type ProjectWorkspacePanels = typeof ProjectPanels.Type;

const StoredWorkspacePanels = Schema.Struct({
  version: Schema.Literal(1),
  /** Most recently used project first. */
  projects: Schema.Array(ProjectPanels),
});
export type WorkspacePanelState = typeof StoredWorkspacePanels.Type;

export const EMPTY_WORKSPACE_PANELS: WorkspacePanelState = { version: 1, projects: [] };

/** The key of one project on one environment. Two environments never share a project's panels. */
export function workspacePanelProjectKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return JSON.stringify([environmentId, projectId]);
}

const unique = (ids: ReadonlyArray<string>) => [...new Set(ids)];

function normalize(project: ProjectWorkspacePanels): ProjectWorkspacePanels | null {
  let open = unique(project.open);
  let active = project.active !== null && open.includes(project.active) ? project.active : null;
  if (open.length > WORKSPACE_PANEL_OPEN_LIMIT) {
    // Keep the showing panel and the newest others.
    const others = open.filter((id) => id !== active);
    const kept = new Set(
      others.slice(others.length - (WORKSPACE_PANEL_OPEN_LIMIT - (active ? 1 : 0))),
    );
    open = open.filter((id) => id === active || kept.has(id));
  }
  active ??= open[0] ?? null;
  const closed = unique(project.closed)
    .filter((id) => !open.includes(id))
    .slice(0, WORKSPACE_PANEL_CLOSED_LIMIT);
  if (open.length === 0 && closed.length === 0) return null;
  return { key: project.key, open, active, closed };
}

function findProject(state: WorkspacePanelState, key: string): ProjectWorkspacePanels {
  return (
    state.projects.find((project) => project.key === key) ?? {
      key,
      open: [],
      active: null,
      closed: [],
    }
  );
}

/** Puts a project's panels first, or forgets the project when it has none left. */
function withProject(
  state: WorkspacePanelState,
  project: ProjectWorkspacePanels,
): WorkspacePanelState {
  const others = state.projects.filter(({ key }) => key !== project.key);
  const next = normalize(project);
  return {
    version: 1,
    projects: (next === null ? others : [next, ...others]).slice(0, WORKSPACE_PANEL_PROJECT_LIMIT),
  };
}

/** Opens a panel in a project, or switches to it when it is already open. */
export function openWorkspacePanel(
  state: WorkspacePanelState,
  key: string,
  panelId: string,
): WorkspacePanelState {
  const project = findProject(state, key);
  return withProject(state, {
    key,
    open: project.open.includes(panelId) ? project.open : [...project.open, panelId],
    active: panelId,
    closed: project.closed.filter((id) => id !== panelId),
  });
}

/**
 * Closes a panel. When it was showing, the panel after it shows, or the one before it when it was
 * the last. Closing a panel that is not open changes nothing.
 */
export function closeWorkspacePanel(
  state: WorkspacePanelState,
  key: string,
  panelId: string,
): WorkspacePanelState {
  const project = findProject(state, key);
  const index = project.open.indexOf(panelId);
  if (index === -1) return state;
  const open = project.open.filter((id) => id !== panelId);
  const active =
    project.active === panelId ? (open[index] ?? open[index - 1] ?? null) : project.active;
  return withProject(state, {
    key,
    open,
    active,
    closed: [panelId, ...project.closed.filter((id) => id !== panelId)],
  });
}

/**
 * Reopens the most recently closed panel the environment still serves. Returns the state unchanged
 * and no panel when none can show.
 */
export function reopenClosedWorkspacePanel(
  state: WorkspacePanelState,
  key: string,
  available: ReadonlyArray<Pick<PluginRuntimeContribution, "id">>,
): { readonly state: WorkspacePanelState; readonly panelId: string | null } {
  const served = new Set(available.map(({ id }) => id));
  const panelId = findProject(state, key).closed.find((id) => served.has(id)) ?? null;
  return panelId === null
    ? { state, panelId }
    : { state: openWorkspacePanel(state, key, panelId), panelId };
}

export interface VisibleWorkspacePanels<C extends Pick<PluginRuntimeContribution, "id">> {
  /** Open panels the environment serves, in the order they were opened. */
  readonly tabs: ReadonlyArray<C>;
  readonly active: C | null;
  /** Whether a closed panel the environment serves can be reopened. */
  readonly canReopen: boolean;
}

/**
 * What a project can show now. A panel whose plugin is not served stays open in the state and
 * shows again when it returns; until then the nearest served panel shows in its place.
 */
export function visibleWorkspacePanels<C extends Pick<PluginRuntimeContribution, "id">>(
  state: WorkspacePanelState,
  key: string,
  available: ReadonlyArray<C>,
): VisibleWorkspacePanels<C> {
  const project = findProject(state, key);
  const byId = new Map(available.map((contribution) => [contribution.id, contribution]));
  const tabs = project.open.flatMap((id) => {
    const contribution = byId.get(id);
    return contribution === undefined ? [] : [contribution];
  });
  let active: C | null = null;
  if (project.active !== null) {
    const index = project.open.indexOf(project.active);
    // The showing panel, else the nearest served one after it, else before it.
    const order = [...project.open.slice(index), ...project.open.slice(0, index).reverse()];
    for (const id of order) {
      const contribution = byId.get(id);
      if (contribution !== undefined) {
        active = contribution;
        break;
      }
    }
  }
  return { tabs, active, canReopen: project.closed.some((id) => byId.has(id)) };
}

/** Forgets a project's panels, as when the project is removed. */
export function forgetWorkspacePanelProject(
  state: WorkspacePanelState,
  key: string,
): WorkspacePanelState {
  return state.projects.some((project) => project.key === key)
    ? { version: 1, projects: state.projects.filter((project) => project.key !== key) }
    : state;
}

const encodeStored = Schema.encodeSync(Schema.fromJsonString(StoredWorkspacePanels));
const decodeStored = Schema.decodeUnknownSync(Schema.fromJsonString(StoredWorkspacePanels));
const STORED_LIMIT = 512 * 1024;

export function encodeWorkspacePanels(state: WorkspacePanelState): string {
  return encodeStored(state);
}

/**
 * Restores saved panels. Anything unreadable, from another version or over the limits restores as
 * nothing open rather than failing the workspace.
 */
export function decodeWorkspacePanels(raw: string | null | undefined): WorkspacePanelState {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > STORED_LIMIT) {
    return EMPTY_WORKSPACE_PANELS;
  }
  let stored: WorkspacePanelState;
  try {
    stored = decodeStored(raw);
  } catch {
    return EMPTY_WORKSPACE_PANELS;
  }
  const seen = new Set<string>();
  const projects: Array<ProjectWorkspacePanels> = [];
  for (const project of stored.projects) {
    if (seen.has(project.key)) continue;
    seen.add(project.key);
    const next = normalize(project);
    if (next !== null) projects.push(next);
    if (projects.length === WORKSPACE_PANEL_PROJECT_LIMIT) break;
  }
  return { version: 1, projects };
}

/** Where a client keeps its panels between launches. Reads are synchronous so a screen opens restored. */
export interface WorkspacePanelStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

const STORAGE_KEY = "t3.workspace-panels.v1";

/**
 * One client's panels, restored once from storage and saved after every change. Screens read it
 * with `useSyncExternalStore`.
 */
export function createWorkspacePanelStore(storage: WorkspacePanelStorage) {
  let state: WorkspacePanelState | null = null;
  const listeners = new Set<() => void>();
  const read = () => {
    if (state === null) {
      try {
        state = decodeWorkspacePanels(storage.getItem(STORAGE_KEY));
      } catch {
        state = EMPTY_WORKSPACE_PANELS;
      }
    }
    return state;
  };
  const write = (next: WorkspacePanelState) => {
    if (next === read()) return;
    state = next;
    try {
      storage.setItem(STORAGE_KEY, encodeWorkspacePanels(next));
    } catch {
      // The panels stay open for this launch; the next one restores what was saved last.
    }
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: read,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    open: (key: string, panelId: string) => write(openWorkspacePanel(read(), key, panelId)),
    close: (key: string, panelId: string) => write(closeWorkspacePanel(read(), key, panelId)),
    reopen(key: string, available: ReadonlyArray<Pick<PluginRuntimeContribution, "id">>) {
      const reopened = reopenClosedWorkspacePanel(read(), key, available);
      write(reopened.state);
      return reopened.panelId;
    },
    forget: (key: string) => write(forgetWorkspacePanelProject(read(), key)),
  };
}

export type WorkspacePanelStore = ReturnType<typeof createWorkspacePanelStore>;
