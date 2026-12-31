interface Frames {
  readonly request: (callback: () => void) => number;
  readonly cancel: (id: number) => void;
}

const animationFrames: Frames = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
};

/**
 * Reads a view's height on the next frame and hands on a laid-out one, rounded up. Nitro views
 * report no layout events, so a screen calls this after every render; the returned cancel drops a
 * measurement a newer render superseded.
 */
export function measureOnNextFrame(
  read: () => number | undefined,
  set: (height: number) => void,
  frames: Frames = animationFrames,
): () => void {
  const id = frames.request(() => {
    const height = read();
    if (height !== undefined && height > 0) set(Math.ceil(height));
  });
  return () => frames.cancel(id);
}
