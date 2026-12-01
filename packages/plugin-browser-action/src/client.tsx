import {
  BrowserParts,
  useBrowserController,
  type BrowserActionResult,
  type BrowserController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect, useState } from "react";

import { browserActionIdentity } from "./identity.ts";

let retainedController: BrowserController | null = null;

function BrowserAction() {
  const { controller, snapshot, actions } = useBrowserController();
  const [status, setStatus] = useState<BrowserActionResult["status"] | "ready">("ready");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the mounted host handle to the emitted fixture probe for post-unmount revocation checks
  useEffect(() => {
    retainedController = controller;
  }, [controller]);
  return (
    <>
      <BrowserParts.ActionButton
        disabled={!snapshot.canNavigate}
        onClick={() => {
          void actions
            .navigate("https://example.com/federated-browser")
            .then((result) => setStatus(result.status));
        }}
      >
        Open fixture
      </BrowserParts.ActionButton>
      <BrowserParts.ActionButton
        disabled={!snapshot.canReload}
        onClick={() => {
          void actions.reload().then((result) => setStatus(result.status));
        }}
      >
        Reload
      </BrowserParts.ActionButton>
      <span data-testid="browser-action-result" aria-live="polite">
        {status}
      </span>
    </>
  );
}

export const uiPlugin = {
  ...browserActionIdentity,
  target: "web",
  contributions: [{ localId: "navigate", kind: "browser.toolbar", Component: BrowserAction }],
} satisfies UiPlugin;

export const runtimeIdentity = {
  useState,
  useBrowserController,
  BrowserParts,
  getRetainedController: () => retainedController,
};
