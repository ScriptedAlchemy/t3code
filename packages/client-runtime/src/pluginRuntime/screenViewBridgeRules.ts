// screenViewBridge.tla.ts model-checks these functions, so this file imports only other rule files.
import { type ScreenView, readScreenView } from "./screenView.ts";
import { admitsAnswer, type ViewClient } from "./screenViewRules.ts";

/** A thread in hand, as the page and the plugin hear of it. */
export interface ViewThread {
  readonly threadId: string;
  readonly projectId: string;
}

/**
 * Where a phone's view stands, as its page is told. `scene` names the one page that may show it:
 * every other change reaches that page as an update.
 */
export interface ViewStanding {
  readonly scene: number;
  readonly environmentId: string;
  readonly place: { readonly projectId: string; readonly stay: number };
  readonly hand:
    | { readonly at: "none" }
    | { readonly at: "here" | "elsewhere" | "returning"; readonly thread: ViewThread };
  readonly movingTo: string | null;
}

/** Null while the view is closed or has no slot, when there is nothing for a page to show. */
export function standingOf(view: ScreenView): ViewStanding | null {
  const { client, hand, movingTo } = readScreenView(view);
  if (client === null || client.projectId === null || view.stage.is === "none") return null;
  return {
    scene: view.stage.scene,
    environmentId: client.environmentId,
    place: { projectId: client.projectId, stay: client.stay },
    hand:
      hand.at === "none"
        ? hand
        : {
            at: hand.at,
            thread: { threadId: hand.thread.threadId, projectId: hand.thread.projectId },
          },
    movingTo,
  };
}

/** Whether the page that shows `shown` takes `next` as an update. Otherwise it needs a new page. */
export const keepsPage = (shown: ViewStanding, next: ViewStanding): boolean =>
  shown.scene === next.scene;

/**
 * Names the web view that shows a standing: mount another one when this changes, and only then.
 * `attempt` counts the pages the user asked for again.
 */
export const screenViewPageKey = (
  page: {
    readonly contributionId: string;
    readonly releaseId: string;
    readonly attempt: number;
  },
  { environmentId, scene }: Pick<ViewStanding, "environmentId" | "scene">,
): string => `${environmentId}|${page.contributionId}|${page.releaseId}|${scene}|${page.attempt}`;

/** Who the page's plugin code asks as: its stay, and the thread while that is here. */
export const viewOwner = ({ environmentId, hand, place }: ViewStanding): ViewClient => ({
  environmentId,
  projectId: place.projectId,
  threadId: hand.at === "here" ? hand.thread.threadId : null,
  stay: place.stay,
});

/** The part of an owner that tells two apart. Every request from a view's page carries it. */
export type ViewAsker = Pick<ViewClient, "stay" | "threadId">;

/** Whether a request, or its answer, still belongs to the view as it stands now. */
export const ownsRequest = (asked: ViewAsker | undefined, now: ViewStanding): boolean =>
  asked !== undefined && admitsAnswer(asked, viewOwner(now));

/** The view with its thread's newer activity. Another thread's activity changes nothing. */
export function withThreadActivity<
  Hand extends ViewStanding["hand"],
  View extends ViewStanding & { readonly hand: Hand },
>(view: View, activity: { readonly scope: { readonly environmentId: string } & ViewThread }): View {
  const { scope } = activity;
  const { hand } = view;
  return hand.at === "here" &&
    scope.environmentId === view.environmentId &&
    scope.projectId === hand.thread.projectId &&
    scope.threadId === hand.thread.threadId
    ? { ...view, hand: { ...hand, activity } }
    : view;
}
