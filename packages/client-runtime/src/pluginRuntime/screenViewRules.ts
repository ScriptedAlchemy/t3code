// screenViewTravel.tla.ts and screenViewStage.tla.ts model-check these functions, so this file
// imports nothing at runtime.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { FeatureOwner } from "./featureScopeRules.ts";

/**
 * Where a plugin screen's live view stands. One `ViewLocation` per window, or per phone stack, holds
 * it all, and only `move` changes it. Placement, place and hand are derived from it.
 */

/** A phone only ever sends "full". */
export type ViewSize = "docked" | "full";

export interface ViewPlace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface ThreadConversation extends ViewPlace {
  readonly kind: "thread";
  readonly threadId: ThreadId;
}
/** A new thread the user has not sent yet. */
export interface DraftConversation extends ViewPlace {
  readonly kind: "draft";
  readonly draftId: string;
}
export type Conversation = ThreadConversation | DraftConversation;

/** A project that is not the conversation's own. Only `isElsewhere` vouches for one. */
export type VisitedProjectId = ProjectId & { readonly __visited: true };

/** Where the view stands while a conversation is beside or under it. */
export type ViewStand =
  | {
      readonly at: "home";
      readonly conversation: ThreadConversation;
      readonly resultKey: string | null;
    }
  | {
      readonly at: "home";
      readonly conversation: DraftConversation;
      readonly resultKey?: never;
    }
  | {
      readonly at: "visit";
      readonly conversation: Conversation;
      readonly projectId: VisitedProjectId;
    };

/** A project change the host is still checking. The caller gives every trip its own `id`. */
export interface ViewTrip {
  readonly id: number;
  readonly to: ProjectId;
}

export type ViewLocation =
  | { readonly on: "nothing" }
  /** No conversation, so always full. */
  | { readonly on: "project"; readonly place: ViewPlace; readonly trip: ViewTrip | null }
  | {
      readonly on: "conversation";
      readonly size: ViewSize;
      readonly stand: ViewStand;
      readonly trip: ViewTrip | null;
    };

/** `size` is the size to take when the view is not already open with a conversation. */
export type ViewEvent =
  /** Any menu entry. `beside` is the conversation on screen. */
  | {
      readonly type: "open";
      readonly place: ViewPlace;
      readonly beside: Conversation | null;
      readonly size: ViewSize;
    }
  /** The user opened another conversation. */
  | { readonly type: "select"; readonly conversation: Conversation; readonly size: ViewSize }
  | { readonly type: "firstSend"; readonly draftId: string; readonly threadId: ThreadId }
  | {
      readonly type: "showResult";
      readonly conversation: ThreadConversation;
      readonly resultKey: string;
      readonly size: ViewSize;
    }
  | { readonly type: "closeResult" }
  /** A history entry or a saved tab. A visit to the conversation's own project is home. */
  | {
      readonly type: "restore";
      readonly conversation: Conversation;
      readonly visiting: ProjectId | null;
      readonly size: ViewSize;
    }
  | { readonly type: "resize"; readonly size: ViewSize }
  /** Travel inside the view. Return is a trip to the conversation's own project. */
  | { readonly type: "go"; readonly to: ProjectId; readonly trip: number }
  | { readonly type: "arrive"; readonly trip: number }
  | { readonly type: "refuse"; readonly trip: number }
  /** A pending request the user opened from the view. */
  | { readonly type: "openRequest"; readonly threadId: ThreadId }
  | { readonly type: "conversationGone"; readonly conversation: Conversation }
  /** The project is no longer listed. */
  | { readonly type: "projectGone"; readonly place: ViewPlace }
  /** The project has a new root under the same id. */
  | { readonly type: "projectReplaced"; readonly place: ViewPlace }
  /** A slot holds the view, or the last one let it go. Leaving a full page is `close`. */
  | { readonly type: "show" }
  | { readonly type: "hide" }
  /** The view has been held without a slot for as long as the host allows. */
  | { readonly type: "expire" }
  /** The view's access changed: its session, its grants or its release. */
  | { readonly type: "revoke" }
  /** The same, where `accessEvent` lets a scene outlive it. It stays, in another stay. */
  | { readonly type: "renew" }
  /** The plugin's code in `scene` threw, so nothing of it is left to show. */
  | { readonly type: "fail"; readonly scene: number }
  /** The user asked for a stopped view again. */
  | { readonly type: "retry" }
  | { readonly type: "close" };

export const NOWHERE: ViewLocation = { on: "nothing" };

export const samePlace = (a: ViewPlace, b: ViewPlace) =>
  a.environmentId === b.environmentId && a.projectId === b.projectId;

const isElsewhere = (
  projectId: ProjectId,
  conversation: Conversation,
): projectId is VisitedProjectId => projectId !== conversation.projectId;

const home = (conversation: Conversation, resultKey: string | null = null): ViewStand =>
  conversation.kind === "thread"
    ? { at: "home", conversation, resultKey }
    : { at: "home", conversation };

const standIn = (conversation: Conversation, projectId: ProjectId): ViewStand =>
  isElsewhere(projectId, conversation)
    ? { at: "visit", conversation, projectId }
    : home(conversation);

type OpenLocation = Exclude<ViewLocation, { readonly on: "nothing" }>;

const openPlace = (location: OpenLocation): ViewPlace => {
  if (location.on === "project") return location.place;
  const { stand } = location;
  return {
    environmentId: stand.conversation.environmentId,
    projectId: stand.at === "visit" ? stand.projectId : stand.conversation.projectId,
  };
};

/** The project on show, or null while the view is closed. */
export const placeOf = (location: ViewLocation): ViewPlace | null =>
  location.on === "nothing" ? null : openPlace(location);

const onProject = (place: ViewPlace): ViewLocation => ({ on: "project", place, trip: null });

const withConversation = (size: ViewSize, stand: ViewStand): ViewLocation => ({
  on: "conversation",
  size,
  stand,
  trip: null,
});

/** The same conversation at the same size, in another project of its environment. */
const inProject = (location: OpenLocation, projectId: ProjectId): ViewLocation =>
  location.on === "project"
    ? onProject({ environmentId: location.place.environmentId, projectId })
    : withConversation(location.size, standIn(location.stand.conversation, projectId));

const sizeOr = (location: ViewLocation, size: ViewSize) =>
  location.on === "conversation" ? location.size : size;

/** Full without a conversation, and null while the view is closed. */
export const placementOf = (location: ViewLocation): ViewSize | null => {
  if (location.on === "nothing") return null;
  return location.on === "conversation" ? location.size : "full";
};

const withoutTrip = (location: ViewLocation): ViewLocation =>
  location.on === "nothing" ? location : { ...location, trip: null };

const withoutTripTo = (location: OpenLocation, place: ViewPlace): ViewLocation => {
  if (location.trip === null) return location;
  const { environmentId } = openPlace(location);
  return samePlace({ environmentId, projectId: location.trip.to }, place)
    ? withoutTrip(location)
    : location;
};

export const sameConversation = (a: Conversation, b: Conversation) =>
  a.kind === "thread"
    ? b.kind === "thread" && a.threadId === b.threadId
    : b.kind === "draft" && a.draftId === b.draftId;

/** The only way a location changes. An event that does not apply returns the same location. */
export function move(location: ViewLocation, event: ViewEvent): ViewLocation {
  switch (event.type) {
    case "open": {
      const { place, beside } = event;
      if (
        location.on === "conversation" &&
        location.stand.conversation.environmentId === place.environmentId
      )
        return inProject(location, place.projectId);
      return beside !== null && samePlace(beside, place)
        ? withConversation(event.size, home(beside))
        : onProject(place);
    }
    case "select":
      if (placeOf(location)?.environmentId !== event.conversation.environmentId) return NOWHERE;
      return withConversation(sizeOr(location, event.size), home(event.conversation));
    case "firstSend": {
      if (location.on !== "conversation") return location;
      const { conversation } = location.stand;
      if (conversation.kind !== "draft" || conversation.draftId !== event.draftId) return location;
      const sent: ThreadConversation = {
        kind: "thread",
        environmentId: conversation.environmentId,
        projectId: conversation.projectId,
        threadId: event.threadId,
      };
      return { ...location, stand: standIn(sent, openPlace(location).projectId) };
    }
    case "showResult":
      return withConversation(
        sizeOr(location, event.size),
        home(event.conversation, event.resultKey),
      );
    case "closeResult":
      return location.on === "conversation" && location.stand.at === "home"
        ? { ...location, stand: home(location.stand.conversation) }
        : location;
    case "restore":
      return withConversation(
        sizeOr(location, event.size),
        standIn(event.conversation, event.visiting ?? event.conversation.projectId),
      );
    case "resize":
      return location.on === "conversation" ? { ...location, size: event.size } : location;
    case "go":
      if (location.on === "nothing") return location;
      return {
        ...location,
        trip: event.to === openPlace(location).projectId ? null : { id: event.trip, to: event.to },
      };
    case "arrive":
      if (location.on === "nothing" || location.trip === null) return location;
      if (location.trip.id !== event.trip) return location;
      return inProject(location, location.trip.to);
    case "refuse":
      if (location.on === "nothing" || location.trip?.id !== event.trip) return location;
      return withoutTrip(location);
    case "openRequest": {
      if (location.on !== "conversation") return location;
      const { conversation } = location.stand;
      // The chat answers its own thread's request, so it must be on screen.
      return conversation.kind === "thread" && conversation.threadId === event.threadId
        ? { ...location, size: "docked" }
        : location;
    }
    case "conversationGone":
      if (location.on !== "conversation") return location;
      if (!sameConversation(location.stand.conversation, event.conversation)) return location;
      // A docked view goes with its chat. It never fills the window by itself.
      return location.size === "docked" ? NOWHERE : onProject(openPlace(location));
    case "projectGone":
      if (location.on === "nothing") return location;
      if (location.on === "conversation") {
        const { stand } = location;
        if (samePlace(stand.conversation, event.place)) return NOWHERE;
        if (samePlace(openPlace(location), event.place))
          return inProject(location, stand.conversation.projectId);
      } else if (samePlace(location.place, event.place)) return NOWHERE;
      return withoutTripTo(location, event.place);
    case "projectReplaced":
      return location.on === "nothing" ? location : withoutTripTo(location, event.place);
    case "hide":
    case "revoke":
    case "renew":
      return withoutTrip(location);
    case "show":
    case "expire":
    case "fail":
    case "retry":
      return location;
    case "close":
      return NOWHERE;
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

/** The thread in hand, as the plugin hears of it. A draft is not a thread yet. */
export type ViewHand =
  | { readonly at: "none" }
  | {
      readonly at: "here";
      readonly thread: ThreadConversation;
      readonly resultKey: string | null;
    }
  | { readonly at: "elsewhere"; readonly thread: ThreadConversation }
  | { readonly at: "returning"; readonly thread: ThreadConversation };

export function handOf(location: ViewLocation): ViewHand {
  if (location.on !== "conversation") return { at: "none" };
  const { stand, trip } = location;
  if (stand.conversation.kind === "draft") return { at: "none" };
  const thread = stand.conversation;
  if (stand.at === "home") return { at: "here", thread, resultKey: stand.resultKey ?? null };
  return { at: trip?.to === thread.projectId ? "returning" : "elsewhere", thread };
}

/**
 * The one scene a window mounts. `scene` is its React key. `stay` names one unbroken stay in one
 * project, so an answer asked for in an earlier stay can be told apart. `last` is the newest id
 * given to either, so an ended scene's id never comes back.
 */
export type ViewStage =
  | { readonly is: "none"; readonly last: number }
  | {
      /** `held` has no slot and waits, out of sight, for one. */
      readonly is: "live" | "held";
      readonly scene: number;
      readonly stay: number;
      readonly place: ViewPlace;
      readonly last: number;
      /** The plugin's code threw. The scene shows that until a new one starts in its place. */
      readonly stopped: boolean;
    };

export const EMPTY_STAGE: ViewStage = { is: "none", last: 0 };

const startScene = ({ last }: ViewStage, place: ViewPlace): ViewStage => ({
  is: "live",
  scene: last + 1,
  stay: last + 1,
  place,
  last: last + 1,
  stopped: false,
});

const endScene = ({ last }: ViewStage): ViewStage => ({ is: "none", last });

const startStay = (stage: ViewStage): ViewStage =>
  stage.is === "none" ? stage : { ...stage, stay: stage.last + 1, last: stage.last + 1 };

/**
 * The stage once its plugin stopped, or the access it was made with is over. New access gives a
 * stopped plugin another try by itself: losing the old one is a common reason to stop.
 */
const afterAccess = (stage: ViewStage, event: ViewEvent): ViewStage => {
  if (event.type === "revoke") return endScene(stage);
  if (stage.is === "none") return stage;
  if (event.type === "fail")
    return event.scene === stage.scene ? { ...stage, stopped: true } : stage;
  if (stage.stopped && (event.type === "retry" || event.type === "renew")) return endScene(stage);
  return event.type === "renew" ? startStay(stage) : stage;
};

/** The stage after `event` moved the view to `location`. */
export function stageAfter(stage: ViewStage, event: ViewEvent, location: ViewLocation): ViewStage {
  if (event.type === "expire") return stage.is === "held" ? endScene(stage) : stage;
  const shown = event.type === "show" || (stage.is === "live" && event.type !== "hide");
  const place = placeOf(location);
  const kept = afterAccess(stage, event);
  if (kept.is === "none") return shown && place !== null ? startScene(kept, place) : kept;
  if (place === null) return { ...kept, is: "held" };
  if (kept.place.environmentId !== place.environmentId)
    return shown ? startScene(kept, place) : endScene(kept);
  const is = shown ? "live" : "held";
  const replaced = event.type === "projectReplaced" && samePlace(event.place, place);
  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };
  return { ...kept, is, place, stay: kept.last + 1, last: kept.last + 1 };
}

/** A slot already on screen shows whatever is opened in it. No new slot appears to say so. */
export const stageInSlot = (stage: ViewStage, location: ViewLocation): ViewStage =>
  stage.is === "live" || location.on === "nothing"
    ? stage
    : stageAfter(stage, { type: "show" }, location);

/** What the view's feature client may reach, and the stay it was made in. */
export interface ViewClient extends FeatureOwner {
  readonly stay: number;
}

/** Null unless a slot shows the running view. It names the thread only while that thread is here. */
export function clientOf(stage: ViewStage, location: ViewLocation): ViewClient | null {
  if (stage.is !== "live" || stage.stopped) return null;
  const hand = handOf(location);
  return {
    environmentId: stage.place.environmentId,
    projectId: stage.place.projectId,
    threadId: hand.at === "here" ? hand.thread.threadId : null,
    stay: stage.stay,
  };
}

/** Whether an answer `asked` for may still be shown. An ended stay or another thread drops it. */
export const admitsAnswer = (
  asked: Pick<ViewClient, "stay" | "threadId">,
  now: ViewClient | null,
): boolean => now !== null && asked.stay === now.stay && asked.threadId === now.threadId;

/**
 * What an environment says of the release a view came from. `updated` runs another release, which
 * this client has not loaded, and `unknown` has not said yet.
 */
export type ReleaseStatus = "running" | "starting" | "off" | "updated" | "unknown";

/** What a view's clients reach the environment with. A null part is missing or not known yet. */
export interface ViewAccess {
  /** One connection's session, compared by identity. */
  readonly session: unknown;
  /** The signed-in session and everything it may do. A dropped connection keeps the last ones. */
  readonly grants: string | null;
  /** The environment said this client may not read its plugins. No answer is not a refusal. */
  readonly denied: boolean;
  readonly release: ReleaseStatus;
  /** The running generation of the view's release. A restarted server makes another one. */
  readonly generation: string | null;
}

export const sameAccess = (a: ViewAccess, b: ViewAccess): boolean =>
  a.session === b.session &&
  a.grants === b.grants &&
  a.denied === b.denied &&
  a.release === b.release &&
  a.generation === b.generation;

const isGone = ({ release }: ViewAccess) => release === "off" || release === "updated";

/**
 * What a change of access does to a view, or null when nothing changed. Lost or replaced grants and
 * a release that is gone end the scene. A reconnect, a restart of the same release, or a first
 * answer to what the view may do only starts another stay.
 */
export function accessEvent(from: ViewAccess, to: ViewAccess): ViewEvent | null {
  if (sameAccess(from, to)) return null;
  const replaced =
    (from.grants !== null && from.grants !== to.grants) || (!isGone(from) && isGone(to));
  return { type: replaced ? "revoke" : "renew" };
}

/**
 * What a client shows where a live view belongs. Only `live` is the plugin's own. `loading`,
 * `reconnecting` and `starting` pass by themselves and keep a scene that has begun.
 */
export type ViewCondition =
  | "live"
  | "loading"
  | "reconnecting"
  | "starting"
  | "off"
  | "updated"
  | "withdrawn"
  | "stopped";

/** Whether a view only has to wait. Its client keeps what it has, and says what it waits for. */
export const conditionPasses = (condition: ViewCondition): boolean =>
  condition === "loading" || condition === "reconnecting" || condition === "starting";

/** The only place that decides which state a view is in, for web and both phones. */
export function viewCondition(access: ViewAccess, stopped: boolean): ViewCondition {
  // A refused client has no session either, and no reconnect brings it back.
  if (access.denied) return "withdrawn";
  if (access.session === null) return access.grants === null ? "loading" : "reconnecting";
  if (access.grants === null || access.release === "unknown") return "loading";
  if (access.release !== "running") return access.release;
  return stopped ? "stopped" : "live";
}

/** Whether a thread is deleted or archived, which is when a view lets go of it. */
export const threadIsGone = (
  deleted: boolean,
  thread: { readonly deletedAt: unknown; readonly archivedAt: unknown } | null,
): boolean =>
  deleted || (thread !== null && (thread.deletedAt !== null || thread.archivedAt !== null));

/** A project a view may stand in or travel to. Its generation changes with its root. */
export interface ListedProject {
  readonly projectId: string;
  readonly generation?: string | undefined;
}

/**
 * What a new project list tells a view. Every listed project counts, so the view hears of the one
 * it stands in, its way home and the end of a trip. `move` ignores the others.
 */
export const projectListEvents = (
  environmentId: EnvironmentId,
  before: ReadonlyArray<ListedProject>,
  after: ReadonlyArray<ListedProject>,
): ReadonlyArray<ViewEvent> => {
  const generations = new Map(after.map((project) => [project.projectId, project.generation]));
  return before
    .filter(
      ({ projectId, generation }) =>
        !generations.has(projectId) || generations.get(projectId) !== generation,
    )
    .map(({ projectId }) => ({
      type: generations.has(projectId) ? "projectReplaced" : "projectGone",
      place: { environmentId, projectId: projectId as ProjectId },
    }));
};
