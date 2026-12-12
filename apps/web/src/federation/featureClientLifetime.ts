export function createFeatureClientLifetime(isCurrent = () => true) {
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
