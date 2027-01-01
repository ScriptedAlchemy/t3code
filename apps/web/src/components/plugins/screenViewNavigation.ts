import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  move,
  sameConversation,
  samePlace,
  type Conversation,
  type ThreadConversation,
  type ViewPlace,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RegisteredScreenView } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";

import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { getUiComposition } from "~/federation/uiComposition";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "~/threadRoutes";
import { pluginPageLink } from "./pluginPageNavigation";
import { hostedIn, readScreenView, sendToScreenView, useScreenViews } from "./screenViews";
import { displacedFiles } from "./useFollowWorkspacePanel";

export interface ShownConversation {
  readonly conversation: Conversation;
  /** The thread whose right panel sits beside the chat. A draft has one before it is sent. */
  readonly panel: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
}

// What a window's chat last showed. Settings covers a chat without ending it.
const shown = new WeakMap<Window, ShownConversation & { readonly onScreen: boolean }>();

const onScreen = (view: Window) => {
  const last = shown.get(view);
  return last?.onScreen ? last : undefined;
};

function screenViewById(viewId: string): RegisteredScreenView | undefined {
  return getUiComposition()
    .getSnapshot()
    .screenViews.find((entry) => entry.id === viewId);
}

/** The screen's own title, which is the view's only name. */
function screenViewTitle(viewId: string, environmentId: ViewPlace["environmentId"]) {
  const pluginId = screenViewById(viewId)?.pluginId;
  if (pluginId === undefined) return undefined;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return config?.featurePlugins
    ?.find((plugin) => plugin.pluginId === pluginId)
    ?.screens?.find((screen) => `${pluginId}/${screen.localId}` === viewId)?.title;
}

const tabInFront = (viewId: string, panel: ScopedThreadRef) => {
  const tab = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel);
  return tab?.kind === "plugin-panel" && tab.contributionId === viewId ? tab : null;
};

/** Brings the view's tab to the front of a panel. Null when that panel cannot show it. */
function openTab(viewId: string, panel: ScopedThreadRef) {
  const title = screenViewTitle(viewId, panel.environmentId);
  return title === undefined
    ? null
    : useRightPanelStore.getState().openPluginPanel(panel, viewId, title);
}

/** The view's tab takes the front of the next chat's panel, in place of what was there. */
function bringTabAlong(viewId: string, { panel, workspaceRoot }: ShownConversation): boolean {
  const displaced = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel);
  const tab = openTab(viewId, panel);
  const entry = screenViewById(viewId);
  if (tab && entry && displaced?.kind === "file" && workspaceRoot)
    displacedFiles.remember(tab, displaced, workspaceRoot, entry.instanceId);
  return tab !== null;
}

/** Whether the draft's first send became, or is becoming, this thread. */
function becameThread(draftId: string, thread: ThreadConversation) {
  const drafts = useComposerDraftStore.getState();
  const id = draftId as DraftId;
  const sent = drafts.getPromotedDraftRedirect(id) ?? drafts.getDraftSession(id);
  return sent?.environmentId === thread.environmentId && sent.threadId === thread.threadId;
}

/** Deleted or archived, which is when its route leaves it too. */
export function hasLeft(state: EnvironmentThreadState) {
  const thread = Option.getOrNull(state.data)?.thread;
  return (
    state.status === "deleted" ||
    (thread !== undefined && (thread.deletedAt !== null || thread.archivedAt !== null))
  );
}

/** The thread beside the view is gone. A docked view goes with it, a full one keeps its project. */
export function outliveThread(
  view: Window,
  router: AppRouter,
  viewId: string,
  thread: ThreadConversation,
) {
  const next = sendToScreenView(view, viewId, { type: "conversationGone", conversation: thread });
  // A pop-out closes with its thread.
  if (next.on === "project" && view === window)
    void router.navigate({ ...pluginPageLink({ id: viewId }, next.place), replace: true });
}

/**
 * The window's chat shows `next`. A view that was in front goes along, one whose tab was closed or
 * covered stays behind, and `tabs` with `front` are the views this chat's own panel holds.
 */
export function showConversation(
  view: Window,
  router: AppRouter,
  next: ShownConversation,
  tabs: ReadonlyArray<string>,
  front: string | null,
) {
  const last = shown.get(view);
  shown.set(view, { ...next, onScreen: true });
  const { conversation } = next;
  for (const { viewId, view: at } of hostedIn(view)) {
    const { location, stage } = at;
    if (location.on === "nothing") continue;
    const send = (event: Parameters<typeof sendToScreenView>[2]) =>
      sendToScreenView(view, viewId, event);
    const beside = location.on === "conversation" ? location.stand.conversation : null;
    const sent =
      beside?.kind === "draft" &&
      conversation.kind === "thread" &&
      becameThread(beside.draftId, conversation);
    // The app picked the next chat itself, so the view does not follow it there.
    if (
      beside?.kind === "thread" &&
      hasLeft(
        appAtomRegistry.get(
          environmentThreadDetails.stateAtom(scopeThreadRef(beside.environmentId, beside.threadId)),
        ),
      )
    ) {
      outliveThread(view, router, viewId, beside);
      continue;
    }
    let kept: boolean;
    if (sent) {
      send({ type: "firstSend", draftId: beside.draftId, threadId: conversation.threadId });
      kept = tabs.includes(viewId) || openTab(viewId, next.panel) !== null;
    } else if (
      beside &&
      sameConversation(beside, conversation) &&
      samePlace(beside, conversation)
    ) {
      kept = tabs.includes(viewId);
    } else {
      const tab =
        beside && last && sameConversation(last.conversation, beside)
          ? tabInFront(viewId, last.panel)
          : null;
      if (tab) displacedFiles.forget(tab);
      kept =
        (beside === null || tab !== null) &&
        stage.is !== "none" &&
        send({ type: "select", conversation, size: "docked" }).on === "conversation" &&
        (front === viewId || bringTabAlong(viewId, next));
    }
    if (!kept) send({ type: "close" });
  }
  // A tab saved from an earlier visit to this chat, or reopened by the user.
  if (front !== null && readScreenView(view, front).location.on === "nothing")
    sendToScreenView(view, front, {
      type: "open",
      place: conversation,
      beside: conversation,
      size: "docked",
    });
}

/** Settings covers the chat, or the chat is gone. Its views wait where they stand. */
export function coverConversation(view: Window) {
  const last = shown.get(view);
  if (last) shown.set(view, { ...last, onScreen: false });
}

/** The chat shows a thread no view can stand beside, such as one without a project. */
export function closeScreenViews(view: Window) {
  coverConversation(view);
  for (const { viewId, view: at } of hostedIn(view))
    if (at.location.on !== "nothing") sendToScreenView(view, viewId, { type: "close" });
}

/** A full view makes room for the chat of `panel`, which it covers. */
export function uncoverChat(panel: ScopedThreadRef): boolean {
  let uncovered = false;
  for (const { window: view, viewId, view: at } of useScreenViews.getState().hosted) {
    const beside = onScreen(view);
    if (
      at.location.on !== "conversation" ||
      at.location.size !== "full" ||
      !beside ||
      scopedThreadKey(beside.panel) !== scopedThreadKey(panel) ||
      !tabInFront(viewId, panel)
    )
      continue;
    sendToScreenView(view, viewId, { type: "resize", size: "docked" });
    uncovered = true;
  }
  return uncovered;
}

/** A view kept beside a chat that is not on screen cannot decide where the next one opens. */
function leaveAbsentConversation(view: Window, viewId: string) {
  const { location } = readScreenView(view, viewId);
  if (location.on !== "conversation") return;
  const beside = onScreen(view);
  if (!beside || !sameConversation(location.stand.conversation, beside.conversation))
    sendToScreenView(view, viewId, { type: "close" });
}

/** Every menu's way in: beside the chat on screen when it belongs to the project, otherwise full. */
export function openScreenView(view: Window, router: AppRouter, viewId: string, place: ViewPlace) {
  leaveAbsentConversation(view, viewId);
  const beside = onScreen(view);
  const event = {
    type: "open",
    place,
    beside: beside?.conversation ?? null,
    size: "docked",
  } as const;
  const { location } = readScreenView(view, viewId);
  if (beside && move(location, event).on === "conversation" && openTab(viewId, beside.panel))
    sendToScreenView(view, viewId, event);
  // The page opens the view when it arrives, as it does for a link and for Back.
  else void router.navigate(pluginPageLink({ id: viewId }, place));
}

/** Opens the view at a search result, beside the thread the search ran in. */
export function openScreenViewResult(
  view: Window,
  router: AppRouter,
  viewId: string,
  conversation: ThreadConversation,
  resultKey: string,
) {
  const panel = scopeThreadRef(conversation.environmentId, conversation.threadId);
  if (!openTab(viewId, panel)) return;
  const beside = onScreen(view);
  sendToScreenView(view, viewId, {
    type: "showResult",
    conversation,
    resultKey,
    size: "docked",
  });
  if (!beside || !sameConversation(beside.conversation, conversation))
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(panel),
    });
}

/** The full page shows `place`: a trip that led here arrives, and anything else opens it. */
export function arriveAtPage(view: Window, viewId: string, place: ViewPlace) {
  leaveAbsentConversation(view, viewId);
  const { location } = readScreenView(view, viewId);
  if (location.on === "project" && samePlace(location.place, place)) return;
  sendToScreenView(
    view,
    viewId,
    location.on === "project" &&
      location.trip?.to === place.projectId &&
      location.place.environmentId === place.environmentId
      ? { type: "arrive", trip: location.trip.id }
      : { type: "open", place, beside: null, size: "full" },
  );
}

/** Leaving the full page closes the view, unless the route leads to a chat it can dock beside. */
export function leavePage(view: Window, viewId: string, router: AppRouter) {
  if (readScreenView(view, viewId).location.on !== "project") return;
  if (resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}) === null)
    sendToScreenView(view, viewId, { type: "close" });
}
