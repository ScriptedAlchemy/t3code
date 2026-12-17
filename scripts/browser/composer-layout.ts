// Playwright serializes this callback into the packaged renderer, so it must stay self-contained.
export function readComposerLayoutGeometry(targetId: string) {
  const target = document.querySelector(`[data-testid="${targetId}"]`);
  if (
    !(target instanceof HTMLElement) ||
    !target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  ) {
    return false;
  }
  const surface = target.closest('[data-chat-composer-surface="true"]');
  if (!(surface instanceof HTMLElement)) return false;
  const items = Array.from(
    surface.querySelectorAll(
      '[data-testid="federated-thread-context-item"], [data-testid="federated-transaction-item"], [data-testid="federated-scoring-item"], [data-testid="federated-index-item"]',
    ),
  ).filter((item) => item.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  if (!items.includes(target)) return false;
  // Preview and remove buttons deliberately overlap inside each image tile.
  const imageFrames = Array.from(
    surface.querySelectorAll('[data-chat-composer-expanded-image="true"]'),
  ).filter((frame) => frame.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const groups = [...items, ...imageFrames];
  const elements = [
    ...Array.from(surface.querySelectorAll("button")).filter(
      (button) =>
        !groups.some((group) => group.contains(button)) &&
        button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    ),
    ...groups,
  ];
  if (elements.length < 4) return false;
  const bounds = elements.map((element) => {
    const rect = element.getBoundingClientRect();
    return {
      label: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  });
  const overlaps = bounds.some((left, index) =>
    bounds
      .slice(index + 1)
      .some(
        (right) =>
          Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x) > 1 &&
          Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y) > 1,
      ),
  );
  const surfaceBounds = surface.getBoundingClientRect();
  const contained = groups.every((group) => {
    const rect = group.getBoundingClientRect();
    return rect.left >= surfaceBounds.left - 1 && rect.right <= surfaceBounds.right + 1;
  });
  return !overlaps && contained ? { bounds, controlsDoNotOverlap: true } : false;
}
