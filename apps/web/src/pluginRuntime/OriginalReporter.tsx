import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "../lib/observeResize";

/**
 * Holds a built-in view's place, such as thread details or a settings section, as tall as the native
 * view the host draws over it, so decorators wrap it and contributions follow it as on web. Tells
 * the host where it sits, and that it is gone once a replacement leaves it out. Its layout effect
 * reports before the page posts `mounted`, so a kept view never blinks.
 */
export function OriginalReporter(props: {
  readonly bridge: Pick<PluginRuntimeClient, "post" | "onOriginalHeight">;
}) {
  const { bridge } = props;
  const [height, setHeight] = useState(0);
  const placeholder = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host measures its own rows and sends their height
  useEffect(() => bridge.onOriginalHeight(setHeight), [bridge]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host draws its rows where the placeholder sits, and hides them once it leaves
  useLayoutEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    let top = -1;
    const report = () => {
      const element = placeholder.current;
      if (!element) return;
      const next = Math.max(
        0,
        Math.round(element.getBoundingClientRect().top - (root?.getBoundingClientRect().top ?? 0)),
      );
      if (next === top) return;
      top = next;
      bridge.post({ _tag: "original", shown: true, top });
    };
    report();
    // Views above the placeholder can grow or shrink after it mounts.
    const stop = root ? observeResize(root, report) : () => {};
    return () => {
      stop();
      bridge.post({ _tag: "original", shown: false });
    };
  }, [bridge]);
  return <div ref={placeholder} data-t3-original="" aria-hidden style={{ height }} />;
}
