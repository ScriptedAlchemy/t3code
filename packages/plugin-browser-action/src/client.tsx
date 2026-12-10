import {
  BrowserParts,
  observeBrowserTarget,
  useBrowserController,
  type BrowserActionResult,
  type BrowserController,
  type BrowserSurfaceProps,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect, useState } from "react";

import { browserActionIdentity } from "./identity.ts";
import { browserActionLabels } from "./labels.ts";

let retainedController: BrowserController | null = null;

function BrowserAction({ locale }: BrowserSurfaceProps) {
  const { controller, snapshot, actions } = useBrowserController();
  const [status, setStatus] = useState<BrowserActionResult["status"] | null>(null);
  const labels = browserActionLabels(locale);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the mounted host handle to the emitted fixture probe for post-unmount revocation checks
  useEffect(() => {
    retainedController = controller;
    return observeBrowserTarget(controller, () => setStatus(null));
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
        {labels.open}
      </BrowserParts.ActionButton>
      <BrowserParts.ActionButton
        disabled={!snapshot.canReload}
        onClick={() => {
          void actions.reload().then((result) => setStatus(result.status));
        }}
      >
        {labels.reload}
      </BrowserParts.ActionButton>
      <span className="sr-only" role="status">
        {status === null ? "" : labels[status]}
      </span>
    </>
  );
}

function BrowserMenuAction({ locale, parts }: BrowserSurfaceProps) {
  const { snapshot, actions } = useBrowserController();
  return (
    <parts.ActionButton disabled={!snapshot.canReload} onClick={() => void actions.reload()}>
      {browserActionLabels(locale).reload}
    </parts.ActionButton>
  );
}

function BrowserPageTitle() {
  const { snapshot } = useBrowserController();
  return <p data-testid="browser-panel-title">{snapshot.title}</p>;
}

export const uiPlugin = {
  ...browserActionIdentity,
  target: "web",
  contributions: [
    { localId: "example-policy", kind: "browser.navigation.deny" },
    { localId: "navigate", kind: "browser.toolbar", Component: BrowserAction },
    { localId: "menu-reload", kind: "browser.menu", Component: BrowserMenuAction },
    { localId: "page-title", kind: "browser.panel", Component: BrowserPageTitle },
  ],
} satisfies UiPlugin;

export const runtimeIdentity = {
  useState,
  useBrowserController,
  BrowserParts,
  getRetainedController: () => retainedController,
};
