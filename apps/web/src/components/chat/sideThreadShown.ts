import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect } from "react";

const shown = new Set<string>();
const waiting = new Map<string, Set<() => void>>();

/** Marks the thread's side pane as on screen while the calling component is mounted. */
export function SideThreadShown({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const key = scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells a waiting host action that the pane has committed
  useLayoutEffect(() => {
    shown.add(key);
    for (const resolve of waiting.get(key) ?? []) resolve();
    return () => {
      shown.delete(key);
    };
  }, [key]);
  return null;
}

/** Resolves once the thread's side pane is on screen, or when `signal` ends the wait. */
export function whenSideThreadShown(threadRef: ScopedThreadRef, signal: AbortSignal) {
  const key = scopedThreadKey(threadRef);
  return new Promise<void>((resolve) => {
    if (shown.has(key) || signal.aborted) return resolve();
    const waiters = waiting.get(key) ?? new Set();
    const finish = () => {
      waiters.delete(finish);
      if (waiters.size === 0) waiting.delete(key);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    waiting.set(key, waiters.add(finish));
    signal.addEventListener("abort", finish, { once: true });
  });
}
