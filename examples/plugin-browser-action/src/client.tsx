import {
  BrowserParts,
  useBrowserController,
  type BrowserController,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useEffect } from "react";

import { browserActionIdentity } from "./identity.ts";

let retainedController: BrowserController | null = null;

function BrowserAction() {
  const { controller, snapshot, actions } = useBrowserController();
  useEffect(() => {
    retainedController = controller;
  }, [controller]);
  return (
    <>
      <BrowserParts.ActionButton
        disabled={!snapshot.canNavigate}
        onClick={() => void actions.navigate("https://example.com/federated-browser")}
      >
        Open test page
      </BrowserParts.ActionButton>
      <BrowserParts.ActionButton
        disabled={!snapshot.canReload}
        onClick={() => void actions.reload()}
      >
        Reload test page
      </BrowserParts.ActionButton>
    </>
  );
}

function BrowserMenuReload() {
  const { snapshot, actions } = useBrowserController();
  return (
    <BrowserParts.ActionButton disabled={!snapshot.canReload} onClick={() => void actions.reload()}>
      Reload test page
    </BrowserParts.ActionButton>
  );
}

function BrowserPageTitle() {
  const { snapshot } = useBrowserController();
  return <p>{snapshot.title}</p>;
}

export const uiPlugin = {
  ...browserActionIdentity,
  target: "web",
  contributions: [
    { localId: "navigate", kind: "browser.toolbar", Component: BrowserAction },
    { localId: "menu-reload", kind: "browser.menu", Component: BrowserMenuReload },
    { localId: "page-title", kind: "browser.panel", Component: BrowserPageTitle },
    { localId: "deny-test-origin", kind: "browser.navigation.deny" },
  ],
} satisfies UiPlugin;

export const readRetainedController = () => retainedController;
