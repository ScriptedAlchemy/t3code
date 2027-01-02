import type { ActivitySnapshot } from "@t3tools/plugin-api/activity";
import type { PluginProjectDestination, WorkspaceActionResult } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";

import type { PluginScreen } from "../pluginCatalog/screens.ts";
import { featureContributionGeneration } from "./admission.ts";
import type { PluginCapability } from "./capabilities.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import { answerFeatureInvoke, type FeatureBridgeContext } from "./featureBridge.ts";
import type { PluginRuntimeMethod, PluginRuntimeParams } from "./protocol.ts";
import type { bindProjectAccess, ProjectAccess, ProjectAdmission } from "./projectNavigation.ts";
import type { ScreenView } from "./screenView.ts";
import { standingOf, viewOwner } from "./screenViewBridgeRules.ts";
import {
  PluginResultKey,
  SCREEN_VIEW_LABEL_LIMIT,
  SCREEN_VIEW_PROJECT_LIMIT,
  ScreenViewMount,
  ScreenViewState,
} from "./screenViewProtocol.ts";
import { bridgedActivity } from "./workspacePanelProtocol.ts";

/**
 * The live view of a plugin screen, from exactly the release this environment runs, or null when
 * the screen declares none or this environment does not serve it. The client then draws the screen.
 */
export function admittedScreenView(
  config: Parameters<typeof featureContributionGeneration>[0],
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  screen: Pick<PluginScreen, "localId" | "source" | "view">,
): PluginRuntimeContribution | null {
  const { pluginId, releaseId, generation } = screen.source;
  if (
    !screen.view ||
    featureContributionGeneration(config, environmentId, screen.source) !== generation
  )
    return null;
  const served = contributions.find(
    (entry) =>
      entry.surface === "screen.view" &&
      entry.id === `${pluginId}/${screen.localId}` &&
      entry.releaseId === releaseId,
  );
  return served ?? null;
}

const strict = { onExcessProperty: "error" } as const;
const readState = Schema.decodeUnknownOption(ScreenViewState, strict);
const readMount = Schema.decodeUnknownOption(ScreenViewMount, strict);
const isResultKey = Schema.is(PluginResultKey);

export interface ScreenViewStateInput {
  readonly view: ScreenView;
  /** The projects the view's `ProjectAccess` lists now. */
  readonly projects: ReadonlyArray<PluginProjectDestination>;
  /** The activity of the thread in hand. Another thread's is left out until the right one loads. */
  readonly activity: ActivitySnapshot | null;
  /** What the thread's composer takes now, or null when it takes nothing. */
  readonly attach: { readonly maxBytes: number } | null;
  readonly canReadFiles: boolean;
  /** True when this client relays preview and device frames and the session may read screens. */
  readonly screens?: boolean;
  /** The view's own release and grants. Its owner is replaced by the view's current one. */
  readonly feature?: FeatureBridgeContext | undefined;
}

/**
 * The state a phone mounts a screen view with, and later sends as an update. Null while nothing
 * shows the view, or when an id would not pass the bridge.
 */
export function screenViewState(input: ScreenViewStateInput): ScreenViewState | null {
  const standing = standingOf(input.view);
  if (standing === null) return null;
  const { environmentId, hand } = standing;
  const { location } = input.view;
  const resultKey =
    location.on === "conversation" && location.stand.at === "home"
      ? location.stand.resultKey
      : undefined;
  const scope = hand.at === "here" ? { environmentId, ...hand.thread } : null;
  const activity =
    scope !== null &&
    input.activity?.scope.environmentId === scope.environmentId &&
    input.activity.scope.projectId === scope.projectId &&
    input.activity.scope.threadId === scope.threadId
      ? bridgedActivity(input.activity)
      : null;
  const state = readState({
    ...standing,
    hand:
      scope === null
        ? hand
        : {
            ...hand,
            activity: activity ?? {
              scope,
              status: "synchronizing",
              sequence: 0,
              actors: [],
              entries: [],
              truncated: false,
            },
            attach: input.attach,
            ...(isResultKey(resultKey) ? { resultKey } : {}),
          },
    projects: input.projects
      .slice(0, SCREEN_VIEW_PROJECT_LIMIT)
      .map((project) => ({ ...project, label: project.label.slice(0, SCREEN_VIEW_LABEL_LIMIT) })),
    canReadFiles: input.canReadFiles,
    ...(input.screens === true ? { screens: true } : {}),
    ...(input.feature
      ? {
          feature: {
            ...input.feature,
            owner: {
              environmentId,
              projectId: standing.place.projectId,
              threadId: viewOwner(standing).threadId,
            },
          },
        }
      : {}),
  });
  return state._tag === "Some" ? state.value : null;
}

/**
 * Equal for two states that differ only in the thread's activity, which a page is sent by itself as
 * it changes. Send the page the whole state only when this changes.
 */
export const screenViewUpdateKey = (state: ScreenViewState): string =>
  JSON.stringify(
    state.hand.at === "here" ? { ...state, hand: { ...state.hand, activity: null } } : state,
  );

/** What a phone mounts for a screen's live view. Null when it would not pass the bridge. */
export function screenViewMount(input: {
  /** `<pluginId>/<localId>` of the screen. */
  readonly contributionId: string;
  readonly release: { readonly pluginId: string; readonly releaseId: string };
  readonly state: ScreenViewState;
}): ScreenViewMount | null {
  const mount = readMount({ surface: "screen.view", ...input });
  return mount._tag === "Some" ? mount.value : null;
}

type ProjectReads = NonNullable<Parameters<typeof bindProjectAccess>[0]["projectReads"]>;

/**
 * A phone's reads of other projects, for `bindProjectAccess`: the view's own release and grants,
 * through the bridge's invoker. Values pass through unchanged; the page decodes them.
 */
export function bridgedProjectReads(input: {
  readonly context: () => FeatureBridgeContext | null;
  readonly invoke: Parameters<typeof answerFeatureInvoke>[3];
}): ProjectReads {
  const cancelled = { ok: false, code: "cancelled", retryable: false } as const;
  return {
    isCurrent: () => {
      const context = input.context();
      return context !== null && context.canRead && context.canReadFiles;
    },
    bind: (scope, lifetime) => async (identity, operation, payload, options) => {
      const request = lifetime.begin(options.signal);
      if (request === null) return cancelled;
      const context = input.context();
      const { localId, version, access, requiresCheckout } = operation;
      try {
        const result = await answerFeatureInvoke(
          context && { ...context, owner: { ...scope, threadId: null } },
          {
            identity,
            operation: {
              localId,
              version,
              scope: "project",
              access,
              ...(requiresCheckout === undefined ? {} : { requiresCheckout }),
            },
            input: payload,
            scope: scope as PluginRuntimeParams<"screenView.readProject">["scope"],
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          },
          request.signal,
          input.invoke,
        );
        // The operation's schemas are `Unknown` here, so the wire value is the plugin's value.
        return result as never;
      } finally {
        request.release();
      }
    },
  };
}

/** What a client gives a screen view: where it may go, and how this client takes it there. */
export interface ScreenViewServices {
  readonly access: Pick<ProjectAccess, "projects" | "admitProject">;
  /** Moves the view to an admitted project. Check `isCurrent` again after any wait. */
  readonly go: (
    project: Extract<ProjectAdmission, { readonly status: "admitted" }>,
  ) => WorkspaceActionResult | Promise<WorkspaceActionResult>;
  readonly closeResult: () => void;
}

const SCREEN_VIEW_METHODS = [
  "screenView.go",
  "screenView.readProject",
  "screenView.closeResult",
] as const satisfies ReadonlyArray<PluginRuntimeMethod>;

const unknownCodecs = { input: Schema.Unknown, output: Schema.Unknown, error: Schema.Unknown };

/**
 * A screen view's travel and its reads of other projects. Only a project the view was told of is
 * admitted here; `ProjectAccess`, which web shares, then decides whether it may still be used.
 */
export const screenViewCapability: PluginCapability<ScreenViewServices> = {
  id: "screen.view",
  methods: SCREEN_VIEW_METHODS,
  admits: (mount, method, params) => {
    if (mount.surface !== "screen.view") return false;
    if (method === "screenView.closeResult") return true;
    const projectId =
      method === "screenView.go"
        ? (params as PluginRuntimeParams<"screenView.go">).projectId
        : projectOf((params as PluginRuntimeParams<"screenView.readProject">).scope);
    return mount.state.projects.some((project) => project.projectId === projectId);
  },
  handlers: (mount, services) =>
    mount.surface !== "screen.view" || services === undefined
      ? {}
      : {
          "screenView.go": async ({ projectId }, signal): Promise<WorkspaceActionResult> => {
            if (signal.aborted) return { status: "refused", reason: "inactive" };
            const project = services.access.admitProject(projectId);
            if (project.status === "refused") return project;
            try {
              return await services.go(project);
            } catch {
              return { status: "failed" };
            }
          },
          "screenView.readProject": async (params, signal) => {
            const { readProject } = services.access.projects;
            const { access } = params.operation;
            if (!readProject || access !== "read")
              return { ok: false, code: "forbidden", retryable: false };
            return readProject(
              params.identity,
              {
                localId: params.operation.localId,
                version: params.operation.version,
                scope: params.operation.scope,
                access,
                ...(params.operation.requiresCheckout === true ? { requiresCheckout: true } : {}),
                ...unknownCodecs,
              },
              params.input,
              {
                scope: params.scope,
                signal,
                ...(params.deadlineMs === undefined ? {} : { deadlineMs: params.deadlineMs }),
              } as Parameters<typeof readProject>[3],
            );
          },
          "screenView.closeResult": async (_params, signal): Promise<WorkspaceActionResult> => {
            if (signal.aborted) return { status: "refused", reason: "inactive" };
            services.closeResult();
            return { status: "completed" };
          },
        },
};

const projectOf = (scope: PluginRuntimeParams<"screenView.readProject">["scope"]) =>
  "projectId" in scope ? scope.projectId : undefined;
