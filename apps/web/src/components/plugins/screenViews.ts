import {
  advanceScreenView,
  CLOSED_SCREEN_VIEW,
  SCREEN_VIEW_HOLD_MS,
  type ScreenView,
} from "@t3tools/client-runtime/pluginRuntime/screenView";
import {
  stageInSlot,
  type ViewEvent,
  type ViewLocation,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { create } from "zustand";

import { isInSlot, placeInSlot, settleOutOfSlot, takeFromSlot } from "./stageElement";

/** One plugin screen's live view in one window. */
export interface HostedScreenView {
  readonly window: Window;
  /** The screen's qualified ID, which is also its tab's and its page's. */
  readonly viewId: string;
  /** The one element the view is ever drawn in. Slots take turns holding it. */
  readonly element: HTMLElement;
  /** The only copy of where the view stands. The panel, the page and the plugin's props read it. */
  readonly view: ScreenView;
}

export const useScreenViews = create<{ readonly hosted: ReadonlyArray<HostedScreenView> }>(() => ({
  hosted: [],
}));

const holdingBoxes = new WeakMap<Window, HTMLElement>();
const holds = new WeakMap<HTMLElement, number>();

const find = (hosted: ReadonlyArray<HostedScreenView>, view: Window, viewId: string) =>
  hosted.find((entry) => entry.window === view && entry.viewId === viewId);

export const readHosted = (view: Window, viewId: string) =>
  find(useScreenViews.getState().hosted, view, viewId);

export const readScreenView = (view: Window, viewId: string): ScreenView =>
  readHosted(view, viewId)?.view ?? CLOSED_SCREEN_VIEW;

export const useHostedScreenView = (view: Window, viewId: string | null): ScreenView =>
  useScreenViews(
    ({ hosted }) => (viewId && find(hosted, view, viewId)?.view) || CLOSED_SCREEN_VIEW,
  );

function host(view: Window, viewId: string): HostedScreenView {
  const existing = readHosted(view, viewId);
  if (existing) return existing;
  const element = document.createElement("div");
  element.className = "flex min-h-0 min-w-0 flex-1 flex-col";
  const created = { window: view, viewId, element, view: CLOSED_SCREEN_VIEW };
  useScreenViews.setState(({ hosted }) => ({ hosted: [...hosted, created] }));
  return created;
}

/** The only way a view in a window changes. Returns where it stands now. */
export function sendToScreenView(view: Window, viewId: string, event: ViewEvent): ViewLocation {
  const hosted = host(view, viewId);
  const { element } = hosted;
  const before = hosted.view;
  const { location, stage } = advanceScreenView(before, event);
  const next = { location, stage: isInSlot(element) ? stageInSlot(stage, location) : stage };
  if (next.location !== before.location || next.stage !== before.stage) {
    const changed = { ...hosted, view: next };
    useScreenViews.setState((state) => ({
      hosted: state.hosted.map((entry) => (entry === hosted ? changed : entry)),
    }));
  }
  if (next.stage.is !== "held") {
    window.clearTimeout(holds.get(element));
    holds.delete(element);
  } else if (!holds.has(element)) {
    holds.set(element, window.setTimeout(endHold, SCREEN_VIEW_HOLD_MS, view, viewId));
  }
  return next.location;
}

function endHold(view: Window, viewId: string) {
  sendToScreenView(view, viewId, { type: "expire" });
  // Its page was left for a thread that never showed.
  if (readScreenView(view, viewId).location.on === "project")
    sendToScreenView(view, viewId, { type: "close" });
}

/** Shows the view in `slot` until the returned cleanup runs. */
export function holdInSlot(view: Window, viewId: string, slot: HTMLElement): () => void {
  const { element } = host(view, viewId);
  placeInSlot(element, slot);
  sendToScreenView(view, viewId, { type: "show" });
  return () => {
    if (element.parentElement !== slot) return;
    takeFromSlot(element, holdingBoxes.get(view));
    // The next slot mounts in the same commit. Only a view without one is hidden.
    queueMicrotask(() => {
      if (isInSlot(element)) return;
      settleOutOfSlot(element);
      if (readHosted(view, viewId)) sendToScreenView(view, viewId, { type: "hide" });
    });
  };
}

/** Where the window keeps views without a slot. Its views end with it. */
export function provideHoldingBox(view: Window, box: HTMLElement): () => void {
  holdingBoxes.set(view, box);
  return () => {
    holdingBoxes.delete(view);
    for (const { element } of hostedIn(view)) window.clearTimeout(holds.get(element));
    useScreenViews.setState(({ hosted }) => ({
      hosted: hosted.filter((entry) => entry.window !== view),
    }));
  };
}

let trips = 0;
/** Names a trip, so an answer to an earlier one is told apart. */
export const nextTrip = () => ++trips;

export const hostedIn = (view: Window) =>
  useScreenViews.getState().hosted.filter((entry) => entry.window === view);
