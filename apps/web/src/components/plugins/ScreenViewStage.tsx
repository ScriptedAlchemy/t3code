import { useRouter } from "@tanstack/react-router";
import { Suspense, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { lazyPanel } from "~/lib/lazyPanel";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { provideHoldingBox, useScreenViews } from "./screenViews";

const StagedScreenView = lazyPanel(async () => ({
  default: (await import("./StagedScreenView")).StagedScreenView,
}));

/**
 * Mounts a window's live plugin views, each once, in an element that the panel and the page take
 * turns showing. Neither of those mounts plugin code, so no route or panel change ends a scene.
 */
export function ScreenViewStage() {
  const view = useOwnerWindow();
  const router = useRouter();
  const holdingBox = useRef<HTMLDivElement>(null);
  const hosted = useScreenViews(
    useShallow((state) => state.hosted.filter((entry) => entry.window === view)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the view store the window's box for elements without a slot, and ends the window's views with it
  useLayoutEffect(() => provideHoldingBox(view, holdingBox.current!), [view]);
  return (
    <>
      {/* Not displayed, so a view without a slot measures nothing and stops drawing. */}
      <div ref={holdingBox} hidden />
      {hosted.map(({ viewId, element, view: { location, stage } }) =>
        stage.is === "none"
          ? null
          : createPortal(
              <Suspense fallback={null}>
                <StagedScreenView
                  key={stage.scene}
                  window={view}
                  router={router}
                  viewId={viewId}
                  location={location}
                  stage={stage}
                />
              </Suspense>,
              element,
              viewId,
            ),
      )}
    </>
  );
}
