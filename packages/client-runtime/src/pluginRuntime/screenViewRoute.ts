import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginProjectDestination } from "@t3tools/plugin-api/ui";

import { advanceScreenView, type ScreenView } from "./screenView.ts";
import { placeOf, type ThreadConversation, type ViewEvent } from "./screenViewRules.ts";

/** Where a phone's route opens a plugin screen's live view, and with which thread in hand. */
export interface ScreenViewRoute {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | undefined;
  readonly resultKey?: string | undefined;
}

/**
 * The view once its route opened, or changed while it is open. A phone's view always fills its
 * screen. Another thread, project or result moves the same scene; another environment starts one.
 */
export function routeScreenView(view: ScreenView, route: ScreenViewRoute): ScreenView {
  const moved = advanceScreenView(view, routeEvent(view, route));
  return moved.stage.is === "live" ? moved : advanceScreenView(moved, { type: "show" });
}

function routeEvent({ location }: ScreenView, route: ScreenViewRoute): ViewEvent {
  const { environmentId, projectId, threadId, resultKey } = route;
  const place = { environmentId, projectId };
  if (threadId === undefined) return { type: "open", place, beside: null, size: "full" };
  const conversation: ThreadConversation = { kind: "thread", ...place, threadId };
  if (resultKey !== undefined) return { type: "showResult", conversation, resultKey, size: "full" };
  return placeOf(location)?.environmentId === environmentId
    ? { type: "select", conversation, size: "full" }
    : { type: "open", place, beside: conversation, size: "full" };
}

/** Takes an open view to a project the client has just admitted, so the trip has nothing to wait for. */
export const travelScreenView = (view: ScreenView, to: ProjectId): ScreenView =>
  advanceScreenView(advanceScreenView(view, { type: "go", to, trip: 1 }), {
    type: "arrive",
    trip: 1,
  });

/** The view once the projects it may visit changed from `before` to `after`. */
export function relistScreenView(
  view: ScreenView,
  environmentId: EnvironmentId,
  before: ReadonlyArray<PluginProjectDestination>,
  after: ReadonlyArray<PluginProjectDestination>,
): ScreenView {
  const generations = new Map(after.map((project) => [project.projectId, project.generation]));
  return before.reduce((current, { projectId, generation }) => {
    const place = { environmentId, projectId: projectId as ProjectId };
    if (!generations.has(projectId))
      return advanceScreenView(current, { type: "projectGone", place });
    return generations.get(projectId) === generation
      ? current
      : advanceScreenView(current, { type: "projectReplaced", place });
  }, view);
}
