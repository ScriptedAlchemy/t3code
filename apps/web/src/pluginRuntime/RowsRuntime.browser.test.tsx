import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRowSizes,
  type PluginRuntimeInbound,
  type RowsMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createPluginRowsSession,
  pluginRowFrame,
  pluginRowTouchSlots,
} from "@t3tools/client-runtime/pluginRuntime/rows";
import type { UiViewCompositionProps, UiViewProps } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import { page } from "@rstest/browser";
import type { ComponentType } from "react";

import { act, render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

type Composition = UiViewCompositionProps<"timeline.message">;

/** Wraps the host's row: a fixed band before it and after it. */
function Banner(props: Composition) {
  return (
    <>
      <div style={{ height: 20, overflow: "hidden" }}>
        Before {props.data.messageId} in {props.scope.threadId}
      </div>
      <props.Original />
      <button type="button" style={{ height: 30, display: "block", overflow: "hidden" }}>
        After {props.data.messageId}
      </button>
    </>
  );
}
/** Replaces one message's row and keeps the others. */
function Swap(props: Composition) {
  return props.data.text === "replace me" ? (
    <div style={{ height: 25, overflow: "hidden" }}>Replaced {props.data.messageId}</div>
  ) : (
    <props.Original />
  );
}
function Note(props: UiViewProps<"timeline.message">) {
  return <div style={{ height: 10, overflow: "hidden" }}>Note for {props.data.messageId}</div>;
}
const Foreign = () => <div>Unadmitted view</div>;

const view = (
  id: string,
  kind: "view.contribution" | "view.decorator" | "view.replacement",
  Component: ComponentType<never>,
) => ({
  id,
  pluginId: id.slice(0, id.lastIndexOf("/")),
  releaseId: "1",
  instanceId: 1,
  selected: true,
  kind,
  surface: "timeline.message" as const,
  Component,
});

const row = (id: string, y: number, text: string, originalHeight: number) => ({
  id,
  rect: { x: 0, y, width: 320, height: 0 },
  originalHeight,
  scope: { projectId: "project", threadId: `thread-${id}` },
  data: { messageId: id, role: "assistant" as const, text, streaming: false },
});

/** The runtime page and a native host joined as the WebView joins them. */
async function open() {
  const session = createPluginRowsSession();
  const first = session.next("timeline.message", [
    row("a", 0, "hello", 40),
    row("b", 200, "replace me", 50),
  ]);
  const mount: RowsMount = {
    surface: "rows",
    view: "timeline.message",
    environmentId: "env",
    admitted: [{ pluginId: "example/rows", releaseId: "1" }],
    layout: first,
  };
  const answers: PluginRowSizes[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({}),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onRowSizes: (sizes) => answers.push(sizes),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  const snapshot = {
    views: [
      view("example/rows/banner", "view.decorator", Banner as ComponentType<never>),
      view("example/rows/swap", "view.replacement", Swap as ComponentType<never>),
      view("example/rows/note", "view.contribution", Note as ComponentType<never>),
      view("example/other/foreign", "view.contribution", Foreign as ComponentType<never>),
    ],
  };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  return { screen, session, host, answers, first };
}

describe("plugin runtime rows", () => {
  it("wraps each native row in its views, with its own scope, and reports where the row goes", async () => {
    const { screen, session, host, answers, first } = await open();
    await using _screen = screen;
    await expect.element(page.getByText("Before a in thread-a")).toBeVisible();
    await expect.element(page.getByText("Before b in thread-b")).toBeVisible();
    await expect.element(page.getByText("Note for a")).toBeVisible();
    await expect.element(page.getByText("Replaced b")).toBeVisible();
    expect(document.body.textContent).not.toContain("Unadmitted view");
    expect(document.body.textContent).not.toContain("Replaced a");

    // Row a keeps the host's row between the bands; row b's replacement drew instead of it.
    await expect
      .poll(() => {
        const sizes = session.accept(answers.at(-1) ?? { revision: -1, rows: [] });
        return sizes && Object.fromEntries(sizes);
      })
      .toEqual({
        a: { height: 20 + 40 + 30 + 10, original: true, originalTop: 20 },
        b: { height: 20 + 25 + 30 + 10, original: false, originalTop: 0 },
      });
    const sizes = session.accept(answers.at(-1)!)!;
    expect(pluginRowFrame(sizes.get("a"), 40)).toEqual({
      paddingTop: 20,
      paddingBottom: 40,
      hidden: false,
    });
    expect(pluginRowFrame(sizes.get("b"), 50)).toEqual({
      paddingTop: 85,
      paddingBottom: 0,
      hidden: true,
    });
    // Touches reach the page above and below row a's native row, and all of row b's slot.
    expect(
      pluginRowTouchSlots("page", first, sizes).map(({ id, rect }) => [id, rect.y, rect.height]),
    ).toEqual([
      ["a:before", 0, 20],
      ["a:after", 60, 40],
      ["b:replacement", 200, 85],
    ]);

    // A clicked view in the page answers as the page; the band sits where the slot says.
    await page.getByRole("button", { name: "After a" }).click();
    const after = document.querySelector<HTMLElement>('[data-row="a"]')!;
    expect(after.style.top).toBe("0px");

    // A scrolled list sends new rows; the page moves the slot and answers the new layout.
    const scrolled = session.next("timeline.message", [row("a", 120, "hello", 40)]);
    await act(() => host.rows(scrolled));
    expect(document.querySelector<HTMLElement>('[data-row="a"]')!.style.top).toBe("120px");
    expect(document.querySelector('[data-row="b"]')).toBeNull();
    await expect.poll(() => answers.at(-1)?.revision).toBe(scrolled.revision);
    expect(session.accept(answers.at(-1)!)?.get("a")).toEqual({
      height: 100,
      original: true,
      originalTop: 20,
    });
  });
});

type ActionsComposition = UiViewCompositionProps<"timeline.actions">;

/** Wraps a message's native actions: a band before them and one after. */
function ActionsBand(props: ActionsComposition) {
  return (
    <>
      <div style={{ height: 12, overflow: "hidden" }}>Actions before {props.data.messageId}</div>
      <props.Original />
      <div style={{ height: 14, overflow: "hidden" }}>Actions after {props.data.messageId}</div>
    </>
  );
}
function ActionsNote(props: UiViewProps<"timeline.actions">) {
  return <div style={{ height: 8, overflow: "hidden" }}>Actions note {props.data.role}</div>;
}

describe("plugin runtime rows for message actions", () => {
  it("serves a message and its actions on one page, each with its own views, in web order", async () => {
    const session = createPluginRowsSession();
    const layout = session.next("timeline.message", [
      row("m", 0, "hello", 40),
      // Its actions row carries the message's own data, as the native action row does.
      { ...row("m", 120, "hello", 24), id: "m:actions", view: "timeline.actions" as const },
    ]);
    const mount: RowsMount = {
      surface: "rows",
      view: "timeline.message",
      environmentId: "env",
      admitted: [{ pluginId: "example/rows", releaseId: "1" }],
      layout,
    };
    const answers: PluginRowSizes[] = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => ({}),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
      onRowSizes: (sizes) => answers.push(sizes),
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    const actionsView = (
      id: string,
      kind: "view.contribution" | "view.decorator",
      Component: ComponentType<never>,
    ) => ({ ...view(id, kind, Component), surface: "timeline.actions" as const });
    const snapshot = {
      views: [
        view("example/rows/banner", "view.decorator", Banner as ComponentType<never>),
        actionsView(
          "example/rows/actions-band",
          "view.decorator",
          ActionsBand as ComponentType<never>,
        ),
        actionsView(
          "example/rows/actions-note",
          "view.contribution",
          ActionsNote as ComponentType<never>,
        ),
      ],
    };
    const registry = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      reportRenderFailure: () => {},
    } as unknown as ComposerUiRegistry;
    await using _screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.element(page.getByText("Actions before m")).toBeVisible();

    // The message's decorator stays on the message; the actions' views stay on the actions.
    const message = document.querySelector<HTMLElement>('[data-row="m"]')!;
    const actions = document.querySelector<HTMLElement>('[data-row="m:actions"]')!;
    expect(message.textContent).toContain("Before m in thread-m");
    expect(message.textContent).not.toContain("Actions");
    expect(actions.textContent).not.toContain("Before m");
    // Web's order: the decorator before the native actions, the actions, the decorator after,
    // then additions.
    const order = [...actions.querySelectorAll("div")]
      .map((element) =>
        element.hasAttribute("data-host-row") ? "native actions" : (element.textContent ?? ""),
      )
      .filter((text) => text === "native actions" || !text.includes("\n"))
      .filter((text) => text.length > 0);
    expect(order).toEqual([
      "Actions before m",
      "native actions",
      "Actions after m",
      "Actions note assistant",
    ]);
    await expect
      .poll(() => {
        const sizes = session.accept(answers.at(-1) ?? { revision: -1, rows: [] });
        return sizes?.get("m:actions");
      })
      .toEqual({ height: 12 + 24 + 14 + 8, original: true, originalTop: 12 });
    expect(pluginRowFrame(session.accept(answers.at(-1)!)!.get("m:actions"), 24)).toEqual({
      paddingTop: 12,
      paddingBottom: 22,
      hidden: false,
    });
  });
});
