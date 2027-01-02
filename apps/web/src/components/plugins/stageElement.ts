/** Marks an element that shows a screen view, so a view's element knows when it is on screen. */
export const SLOT_ATTRIBUTE = "data-screen-view-slot";

export const isInSlot = (element: HTMLElement) =>
  element.parentElement?.hasAttribute(SLOT_ATTRIBUTE) === true;

/** What had focus in an element on its way between slots. */
const focusInTransit = new WeakMap<HTMLElement, HTMLElement>();

function focusedWithin(element: HTMLElement): HTMLElement | undefined {
  let active = element.ownerDocument.activeElement;
  if (active === null || !element.contains(active)) return undefined;
  while (active.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return "focus" in active ? (active as HTMLElement) : undefined;
}

/** A view hears nothing of its own move: a blur would make it drop the keys the user holds. */
function withoutFocusEvents(view: Window, action: () => void) {
  const swallow = (event: Event) => event.stopImmediatePropagation();
  const types = ["blur", "focusout", "focus", "focusin"];
  for (const type of types) view.addEventListener(type, swallow, true);
  try {
    action();
  } finally {
    for (const type of types) view.removeEventListener(type, swallow, true);
  }
}

/**
 * Moves a mounted view's element without ending its scene. `moveBefore` keeps focus and held keys,
 * but takes only an element that is already in the page. Elsewhere `appendChild` drops the focus.
 */
function moveElement(element: HTMLElement, parent: HTMLElement) {
  if (element.isConnected && parent.isConnected && "moveBefore" in parent)
    parent.moveBefore(element, null);
  else parent.appendChild(element);
}

/** Puts the element in `slot` with the focus it had where it came from. */
export function placeInSlot(element: HTMLElement, slot: HTMLElement) {
  const view = slot.ownerDocument.defaultView ?? window;
  withoutFocusEvents(view, () => {
    const focused = focusedWithin(element) ?? focusInTransit.get(element);
    focusInTransit.delete(element);
    moveElement(element, slot);
    const { activeElement, body } = slot.ownerDocument;
    if (focused && (activeElement === null || activeElement === body))
      focused.focus({ preventScroll: true });
  });
}

/** Takes the element out of its slot before React removes the slot, and out of sight. */
export function takeFromSlot(element: HTMLElement, holdingBox: HTMLElement | undefined) {
  const view = element.ownerDocument.defaultView ?? window;
  const focused = focusedWithin(element);
  if (focused) focusInTransit.set(element, focused);
  withoutFocusEvents(view, () => {
    if (holdingBox) moveElement(element, holdingBox);
    else element.remove();
  });
}

/** No slot took the element at once, so its focus is gone for good. */
export const settleOutOfSlot = (element: HTMLElement) => focusInTransit.delete(element);
