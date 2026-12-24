import { isElementOfAnyWindow } from "./ownerWindow";

const EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");

/** Tells whether the user typed in a field after this call and is still in that field. */
export function watchTyping(doc: Document) {
  let field: Element | null = null;
  const onKeyDown = () => {
    field = isEditableFocused(doc.activeElement) ? doc.activeElement : null;
  };
  doc.addEventListener("keydown", onKeyDown, true);
  return {
    isTyping: () => field !== null && field === doc.activeElement,
    stop: () => doc.removeEventListener("keydown", onKeyDown, true),
  };
}

/** Includes focused descendants of open shadow roots, whose key events target the host. */
export function isEditableFocused(target: EventTarget | null = document.activeElement): boolean {
  let element = isElementOfAnyWindow(target) ? target : null;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element !== null && element.closest(EDITABLE_SELECTOR) !== null;
}
