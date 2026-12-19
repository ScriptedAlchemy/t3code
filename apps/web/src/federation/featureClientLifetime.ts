/** `isCurrent` closes admission as soon as the bound session or grant is gone, before React replaces the client. */
export function createFeatureClientLifetime(isCurrent: () => boolean = () => true) {
  let active = true;
  const requests = new Set<AbortController>();
  const isActive = () => active && isCurrent();
  return {
    isActive,
    resume: () => {
      active = true;
    },
    dispose: () => {
      active = false;
      for (const request of requests) request.abort();
      requests.clear();
    },
    begin: (parent?: AbortSignal) => {
      if (!isActive()) return null;
      const request = new AbortController();
      const abort = () => request.abort();
      requests.add(request);
      parent?.addEventListener("abort", abort, { once: true });
      if (parent?.aborted) request.abort();
      return {
        signal: request.signal,
        release: () => {
          parent?.removeEventListener("abort", abort);
          requests.delete(request);
        },
      };
    },
  };
}

export type FeatureClientLifetime = ReturnType<typeof createFeatureClientLifetime>;
