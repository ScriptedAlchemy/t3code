import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "@rstest/core";

import { type DraftImage, useDraftThumbnails } from "./useDraftThumbnails";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** The hook over a draft the test changes, with renders the test finishes by hand. */
function mount() {
  const renders: Array<{ uri: string; finish: (dataUrl: string | null) => void }> = [];
  const render = (uri: string) =>
    new Promise<string | null>((resolve) => renders.push({ uri, finish: resolve }));
  let shown: ReadonlyMap<string, string> = new Map();
  function Probe(props: {
    readonly draftKey: string;
    readonly images: ReadonlyArray<DraftImage>;
    readonly enabled: boolean;
  }) {
    shown = useDraftThumbnails(props.draftKey, props.images, props.enabled, render);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  const show = (draftKey: string, images: ReadonlyArray<DraftImage>, enabled = true) =>
    act(() => root.render(<Probe draftKey={draftKey} images={images} enabled={enabled} />));
  const finish = (index: number, dataUrl: string | null) =>
    act(async () => {
      renders[index]!.finish(dataUrl);
      // Lets the finished render reach the hook before the test reads it; no clock is involved.
      for (let step = 0; step < 4; step++) await Promise.resolve();
    });
  return { renders, show, finish, shown: () => shown };
}

const image = { id: "img", previewUri: "file:///private/var/mobile/shot.png" };

it("renders nothing until a plugin page draws the draft", async () => {
  const { renders, show } = mount();
  await show("a", [image], false);
  expect(renders).toHaveLength(0);
});

it("keeps a bounded thumbnail of an image still in the draft shown", async () => {
  const { renders, show, finish, shown } = mount();
  await show("a", [image]);
  expect(renders.map(({ uri }) => uri)).toEqual([image.previewUri]);
  await finish(0, PIXEL);
  expect([...shown()]).toEqual([["img", PIXEL]]);
  // Nothing about the image's path reaches what the page is sent.
  expect(JSON.stringify([...shown()])).not.toContain("file://");
});

it("drops a thumbnail that finishes after the user left the draft", async () => {
  const { show, finish, shown } = mount();
  await show("a", [image]);
  await show("b", [image]);
  await finish(0, PIXEL);
  expect(shown().size).toBe(0);
});

it("drops a thumbnail that finishes after the image was removed", async () => {
  const { show, finish, shown } = mount();
  await show("a", [image]);
  await show("a", []);
  await finish(0, PIXEL);
  expect(shown().size).toBe(0);
});

it("drops a result that is not a bounded inline image", async () => {
  const { show, finish, shown } = mount();
  await show("a", [image]);
  await finish(0, image.previewUri);
  expect(shown().size).toBe(0);
});
