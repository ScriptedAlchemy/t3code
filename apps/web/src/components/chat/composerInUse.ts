let isComposing = false;
let lastInputAt = 0;
let lastDragAt = 0;

if (typeof window !== "undefined" && typeof document !== "undefined") {
  const on = (type: string, listener: () => void) => window.addEventListener(type, listener, true);
  on("compositionstart", () => (isComposing = true));
  on("compositionend", () => (isComposing = false));
  on("beforeinput", () => (lastInputAt = Date.now()));
  on("dragover", () => (lastDragAt = Date.now()));
}

/** Whether the user is typing, composing a character, dragging, or has a menu open. */
export function isComposerInUse(): boolean {
  if (typeof document === "undefined") return false;
  return (
    isComposing ||
    Date.now() - lastInputAt < 1_000 ||
    Date.now() - lastDragAt < 500 ||
    document.querySelector(':is([role="menu"], [role="listbox"]):not([aria-hidden="true"] *)') !==
      null
  );
}
