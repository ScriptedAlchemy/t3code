import {
  admitsAnswer,
  clientOf,
  EMPTY_STAGE,
  handOf,
  move,
  NOWHERE,
  placementOf,
  placeOf,
  stageAfter,
  type ViewClient,
  type ViewEvent,
  type ViewHand,
  type ViewLocation,
  type ViewPlace,
  type ViewSize,
  type ViewStage,
} from "./screenViewRules.ts";

/**
 * A plugin screen's live view in one window or phone stack. A host keeps `location` in the one place
 * it owns, such as its history entry or route, and `stage` beside what it mounts.
 */
export interface ScreenView {
  readonly location: ViewLocation;
  readonly stage: ViewStage;
}

/** How long a scene waits without a slot, so moving between surfaces or looking away keeps it. */
export const SCREEN_VIEW_HOLD_MS = 20_000;

export const CLOSED_SCREEN_VIEW: ScreenView = { location: NOWHERE, stage: EMPTY_STAGE };

export function advanceScreenView(view: ScreenView, event: ViewEvent): ScreenView {
  const location = move(view.location, event);
  return { location, stage: stageAfter(view.stage, event, location) };
}

/** What a host draws and passes to the plugin. */
export interface ScreenViewReading {
  readonly place: ViewPlace | null;
  readonly placement: ViewSize | null;
  readonly hand: ViewHand;
  readonly movingTo: ViewPlace["projectId"] | null;
  readonly client: ViewClient | null;
}

export function readScreenView({ location, stage }: ScreenView): ScreenViewReading {
  return {
    place: placeOf(location),
    placement: placementOf(location),
    hand: handOf(location),
    movingTo: location.on === "nothing" ? null : (location.trip?.to ?? null),
    client: clientOf(stage, location),
  };
}

export const screenViewAdmits = ({ location, stage }: ScreenView, asked: ViewClient) =>
  admitsAnswer(asked, clientOf(stage, location));
