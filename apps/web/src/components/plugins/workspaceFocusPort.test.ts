import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceFocusTarget } from "~/lib/workspaceFocus";

import { createRuntimeRequestFocusPort } from "./workspaceFocusPort";

interface FakeElement {
  readonly contains: (other: unknown) => boolean;
}

function fakeDocument(name: string) {
  const request: FakeElement = { contains: (other) => other === request || other === button };
  const button: FakeElement = { contains: (other) => other === button };
  const elsewhere: FakeElement = { contains: (other) => other === elsewhere };
  const state = {
    name,
    rendered: false,
    viewerShown: false,
    activeElement: elsewhere as FakeElement | null,
    request,
    button,
  };
  const document = {
    get activeElement() {
      return state.activeElement;
    },
    querySelector: (selector: string) =>
      (state.rendered && selector === "#request") || (state.viewerShown && selector === "#thread")
        ? state.request
        : null,
  } as unknown as Document;
  return { document, state };
}

function harness() {
  let time = 0;
  const queue: Array<{ document: Document; check: () => void }> = [];
  const requests: Array<{ target: WorkspaceFocusTarget; document: Document }> = [];
  const lifetimes: Array<number | null | undefined> = [];
  const results: string[] = [];
  const port = createRuntimeRequestFocusPort({
    timeoutMs: 100,
    openTimeoutMs: 1_000,
    now: () => time,
    request: (target, document = globalThis.document, _isAvailable, lifetimeMs) => {
      requests.push({ target, document });
      lifetimes.push(lifetimeMs);
      return undefined;
    },
    schedule: (document, check) => {
      const entry = { document, check };
      queue.push(entry);
      return () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
      };
    },
  });
  const frame = (elapsed = 16) => {
    time += elapsed;
    const pending = queue.splice(0);
    for (const entry of pending) entry.check();
  };
  return { port, queue, requests, lifetimes, results, frame };
}

const target = { area: "conversation", selector: "#request" };

describe("runtime request focus port", () => {
  it("settles focused once the destination renders and focus lands inside the request", () => {
    const { port, requests, results, frame } = harness();
    const main = fakeDocument("main");
    port(target, main.document, { isAvailable: () => true, onSettled: (r) => results.push(r) });

    expect(requests).toEqual([{ target, document: main.document }]);
    frame();
    expect(results).toEqual([]);
    main.state.rendered = true;
    main.state.activeElement = main.state.button;
    frame();

    expect(results).toEqual(["focused"]);
  });

  it("leaves the destination open as soon as the user types elsewhere", () => {
    const { port, results, frame } = harness();
    const main = fakeDocument("main");
    let typing = false;
    port(target, main.document, {
      isAvailable: () => true,
      isTyping: () => typing,
      onSettled: (r) => results.push(r),
    });
    frame();
    expect(results).toEqual([]);
    typing = true;
    frame();
    expect(results).toEqual(["shown"]);
  });

  it.each([
    ["from a pop-out into the main window", "main", "popout"],
    ["from the main window into a pop-out", "popout", "main"],
  ])("requests and verifies focus only in the destination document %s", (_name, to, from) => {
    const { port, requests, results, frame } = harness();
    const documents = { main: fakeDocument("main"), popout: fakeDocument("popout") };
    const destination = documents[to as "main" | "popout"];
    const origin = documents[from as "main" | "popout"];
    origin.state.rendered = true;
    origin.state.activeElement = origin.state.button;

    port(target, destination.document, {
      isAvailable: () => true,
      onSettled: (r) => results.push(r),
    });
    frame();

    expect(requests.map((entry) => entry.document)).toEqual([destination.document]);
    expect(results).toEqual([]);
    destination.state.rendered = true;
    destination.state.activeElement = destination.state.request;
    frame();
    expect(results).toEqual(["focused"]);
  });

  it("settles cancelled immediately on abort and stops checking", () => {
    const { port, queue, results, frame } = harness();
    const main = fakeDocument("main");
    const controller = new AbortController();
    port(target, main.document, {
      isAvailable: () => true,
      onSettled: (r) => results.push(r),
      signal: controller.signal,
    });

    controller.abort();
    expect(results).toEqual(["cancelled"]);
    expect(queue).toHaveLength(0);
    main.state.rendered = true;
    main.state.activeElement = main.state.request;
    frame();
    expect(results).toEqual(["cancelled"]);
  });

  it("does not request focus when already aborted or unavailable", () => {
    const { port, requests, results } = harness();
    const main = fakeDocument("main");
    const controller = new AbortController();
    controller.abort();

    port(target, main.document, {
      isAvailable: () => true,
      onSettled: (r) => results.push(r),
      signal: controller.signal,
    });
    port(target, main.document, { isAvailable: () => false, onSettled: (r) => results.push(r) });

    expect(requests).toEqual([]);
    expect(results).toEqual(["cancelled", "unavailable"]);
  });

  it("settles unavailable when the request goes stale while waiting", () => {
    const { port, results, frame } = harness();
    const main = fakeDocument("main");
    let available = true;
    port(target, main.document, {
      isAvailable: () => available,
      onSettled: (r) => results.push(r),
    });

    frame();
    available = false;
    main.state.rendered = true;
    main.state.activeElement = main.state.request;
    frame();

    expect(results).toEqual(["unavailable"]);
  });

  it("settles unavailable when focus never reaches the request before the deadline", () => {
    const { port, queue, results, frame } = harness();
    const main = fakeDocument("main");
    main.state.rendered = true;
    port(target, main.document, { isAvailable: () => true, onSettled: (r) => results.push(r) });

    for (let index = 0; index < 5; index++) frame(25);

    expect(results).toEqual(["unavailable"]);
    expect(queue).toHaveLength(0);
  });

  // A slow page showed the thread late, and its request row later still.
  it("gives the request its full time once a slow page shows the thread", () => {
    const { port, lifetimes, results, frame } = harness();
    const main = fakeDocument("main");
    port(target, main.document, {
      isAvailable: () => true,
      viewer: "#thread",
      onSettled: (r) => results.push(r),
    });

    for (let index = 0; index < 8; index++) frame(50);
    main.state.viewerShown = true;
    frame(50);
    frame(50);
    expect(results).toEqual([]);
    main.state.rendered = true;
    main.state.activeElement = main.state.button;
    frame(40);

    expect(results).toEqual(["focused"]);
    // The port ends the focus request, so it must not end by itself before that.
    expect(lifetimes).toEqual([null]);
  });

  // The page froze just after it showed the thread, for longer than the whole allowance.
  it("does not count the time a page is frozen", () => {
    const { port, results, frame } = harness();
    const main = fakeDocument("main");
    port(target, main.document, {
      isAvailable: () => true,
      viewer: "#thread",
      onSettled: (r) => results.push(r),
    });

    main.state.viewerShown = true;
    frame();
    frame(5_000);
    expect(results).toEqual([]);
    main.state.rendered = true;
    main.state.activeElement = main.state.button;
    frame();

    expect(results).toEqual(["focused"]);
  });

  it("leaves the thread open when its request never takes focus", () => {
    const { port, queue, results, frame } = harness();
    const main = fakeDocument("main");
    port(target, main.document, {
      isAvailable: () => true,
      viewer: "#thread",
      onSettled: (r) => results.push(r),
    });

    for (let index = 0; index < 8; index++) frame(50);
    main.state.viewerShown = true;
    frame(50);
    frame(50);
    frame(49);
    expect(results).toEqual([]);
    frame(1);
    expect(results).toEqual(["shown"]);
    expect(queue).toHaveLength(0);
  });

  it("settles unavailable when the thread never appears", () => {
    const { port, queue, results, frame } = harness();
    const main = fakeDocument("main");
    port(target, main.document, {
      isAvailable: () => true,
      viewer: "#thread",
      onSettled: (r) => results.push(r),
    });

    for (let index = 0; index < 19; index++) frame(50);
    frame(49);
    expect(results).toEqual([]);
    frame(1);
    expect(results).toEqual(["unavailable"]);
    expect(queue).toHaveLength(0);
  });
});
