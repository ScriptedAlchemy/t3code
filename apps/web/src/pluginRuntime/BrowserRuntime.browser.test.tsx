import {
  browserMount,
  browserNavigationPolicy,
  mobileBrowserBinding,
  mobileBrowserViewData,
  type MobileBrowserState,
} from "@t3tools/client-runtime/pluginRuntime/browser";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { useBrowserController, type BrowserSurfaceProps } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import { page } from "@rstest/browser";
import type { ComponentType } from "react";

import { act, render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const you: PreviewStreamControl = {
  canOperate: true,
  controller: "you",
  generation: 1,
  dialog: null,
};
const agent: PreviewStreamControl = { ...you, controller: "agent" };

function Toolbar(props: BrowserSurfaceProps) {
  const { snapshot, actions } = useBrowserController();
  return (
    <>
      <span>control: {snapshot.control}</span>
      <props.parts.ActionButton onClick={() => void actions.navigate("https://docs.example/a")}>
        Open docs
      </props.parts.ActionButton>
      <props.parts.ActionButton onClick={() => void actions.navigate("https://blocked.example/")}>
        Open blocked
      </props.parts.ActionButton>
    </>
  );
}
function Menu(props: BrowserSurfaceProps) {
  const { actions } = useBrowserController();
  return (
    <props.parts.ActionButton onClick={() => void actions.reload()}>
      Reload page
    </props.parts.ActionButton>
  );
}
const Panel = () => <p>Notes panel</p>;
const Foreign = () => <p>Unadmitted toolbar</p>;

const entry = (id: string, releaseId: string, Component: ComponentType<BrowserSurfaceProps>) => ({
  id,
  pluginId: id.slice(0, id.lastIndexOf("/")),
  releaseId,
  instanceId: 1,
  Component,
});

/** The runtime page and a mobile host over one streamed tab, joined as the WebView joins them. */
async function open() {
  const sent: string[] = [];
  let control: PreviewStreamControl = you;
  const tab = {
    tabId: "tab-1",
    url: "https://app.example/",
    title: "App",
    loading: false,
    hasPage: true,
  };
  const connection = {};
  const state = (): MobileBrowserState => ({
    tab,
    connection,
    streaming: true,
    control,
    canOperate: true,
    visible: true,
  });
  const binding = mobileBrowserBinding("env", "t", state())!;
  const navigation = browserNavigationPolicy({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: 1,
          pluginId: "example/rules",
          releaseId: "1",
          hostApiVersion: "1",
          reactVersion: "19.3.0",
          effectVersion: "4.0.0",
          contributions: [
            {
              localId: "deny",
              kind: "browser.navigation.deny",
              order: 0,
              origins: ["https://blocked.example"],
            },
          ],
          artifacts: {
            web: {
              entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
              expose: "./ui",
            },
          },
        },
      },
    ],
  });
  const listeners = new Set<() => void>();
  const stream = {
    control: () => control,
    navigate: (url: string) => void sent.push(`navigate ${url}`),
    reload: () => void sent.push("reload"),
  };
  const mount = browserMount({
    scope: { environmentId: "env", projectId: null, threadId: "t" },
    tabId: tab.tabId,
    generation: "1",
    data: mobileBrowserViewData(state(), binding),
    admitted: [{ pluginId: "example/lens", releaseId: "1" }],
  });
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      capabilityHandlers(mount, {
        browser: {
          binding,
          read: () => ({ state: state(), binding: mobileBrowserBinding("env", "t", state()) }),
          stream: () => stream,
          denies: navigation.denies,
          subscribe: (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
      }),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  const snapshot = {
    browserToolbar: [
      entry("example/lens/toolbar", "1", Toolbar),
      entry("example/other/toolbar", "1", Foreign),
    ],
    browserMenu: [entry("example/lens/menu", "1", Menu)],
    browserPanels: [entry("example/lens/panel", "1", Panel)],
  };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  const takeAway = async () => {
    control = agent;
    for (const listener of listeners) listener();
    await act(() => host.browser(mobileBrowserViewData(state(), binding)));
  };
  return { screen, sent, takeAway };
}

describe("plugin runtime browser extensions", () => {
  it("renders admitted toolbars, menus and panels, and sends their actions through the host", async () => {
    const { screen, sent, takeAway } = await open();
    await using _screen = screen;
    await expect.element(page.getByText("Notes panel")).toBeVisible();
    await expect.element(page.getByText("control: human")).toBeVisible();
    expect(document.body.textContent).not.toContain("Unadmitted toolbar");

    await page.getByRole("button", { name: "Open docs" }).click();
    await expect.element(page.getByRole("status")).toHaveText("Sent");
    await page.getByRole("button", { name: "Reload page" }).click();
    expect(sent).toEqual(["navigate https://docs.example/a", "reload"]);

    // A denied origin never reaches the stream.
    await page.getByRole("button", { name: "Open blocked" }).click();
    await expect
      .element(page.getByRole("status"))
      .toHaveText("A browser extension blocked this address");

    // Without the user's control the page sees the new controller and its actions are refused.
    await takeAway();
    await expect.element(page.getByText("control: agent")).toBeVisible();
    await page.getByRole("button", { name: "Open docs" }).click();
    await expect.element(page.getByRole("status")).toHaveText("Couldn’t take control of this page");
    expect(sent).toEqual(["navigate https://docs.example/a", "reload"]);
  });
});
