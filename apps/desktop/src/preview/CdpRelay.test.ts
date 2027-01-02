import { describe, expect, it, rs } from "@rstest/core";

import {
  createCdpRelayConnection,
  type CdpRelayConnection,
  type CdpRelayTarget,
} from "./CdpRelay.ts";

const makeTarget = (
  send: CdpRelayTarget["send"],
  setDownloadDirectory: CdpRelayTarget["setDownloadDirectory"] = () => {},
  ackScreencastFrame: CdpRelayTarget["ackScreencastFrame"] = () => {},
): CdpRelayTarget => ({
  send,
  targetId: async () => "GUEST-TARGET",
  url: () => "http://localhost:4719/",
  title: () => "Fixture",
  userAgent: () => "Electron",
  setDownloadDirectory,
  receivesScreencast: () => true,
  ackScreencastFrame,
});

const makeRelay = (target: CdpRelayTarget, write: (raw: string) => void) =>
  createCdpRelayConnection(target, write, () => {});

// Each relay reply resolves after a few microtasks; one macrotask lets them all land.
// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("CDP relay", () => {
  it("announces only the tab's page, under its real target id", async () => {
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(rs.fn()), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(JSON.stringify({ id: 2, method: "Target.createTarget", params: {} }));
    await settle();
    const attach = written.findIndex((message) => message["id"] === 1);
    expect(written.slice(attach, attach + 2)).toEqual([
      { id: 1, result: {} },
      {
        method: "Target.attachedToTarget",
        params: expect.objectContaining({
          sessionId: "t3-preview-page",
          targetInfo: expect.objectContaining({ targetId: "GUEST-TARGET", type: "page" }),
        }),
      },
    ]);
    expect(written).toContainEqual({
      id: 2,
      error: expect.objectContaining({ message: expect.stringContaining("createTarget") }),
    });
  });

  it("forwards page commands to the tab and lets a slow one finish last", async () => {
    const pending: Array<() => void> = [];
    const send = rs.fn(
      (method: string) =>
        new Promise<unknown>((resolve) => pending.push(() => resolve({ method }))),
    );
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(
      JSON.stringify({ id: 5, method: "Page.captureScreenshot", sessionId: "t3-preview-page" }),
    );
    relay.receive(JSON.stringify({ id: 6, method: "DOM.enable", sessionId: "iframe-session" }));
    pending[1]!();
    await settle();
    expect(written).toEqual([
      { id: 6, result: { method: "DOM.enable" }, sessionId: "iframe-session" },
    ]);
    pending[0]!();
    await settle();
    expect(send).toHaveBeenNthCalledWith(1, "Page.captureScreenshot", {}, undefined, undefined);
    expect(send).toHaveBeenNthCalledWith(2, "DOM.enable", {}, "iframe-session", undefined);
    expect(written.at(-1)).toEqual({
      id: 5,
      result: { method: "Page.captureScreenshot" },
      sessionId: "t3-preview-page",
    });
  });

  it("resumes paused child frames, so cross-site iframes run", async () => {
    const send = rs.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), () => {});
    relay.receive(
      JSON.stringify({
        id: 1,
        method: "Runtime.runIfWaitingForDebugger",
        sessionId: "t3-preview-page",
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Runtime.runIfWaitingForDebugger",
        sessionId: "iframe-session",
      }),
    );
    await settle();
    expect(send.mock.calls).toEqual([
      ["Runtime.runIfWaitingForDebugger", {}, "iframe-session", undefined],
    ]);
  });

  it("routes tab events to the page session once the page is announced", async () => {
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(rs.fn()), (raw) => written.push(JSON.parse(raw)));
    relay.event("Page.loadEventFired", {}, undefined);
    expect(written).toEqual([]);
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    await settle();
    relay.event("Page.loadEventFired", { timestamp: 1 }, "");
    relay.event("Runtime.consoleAPICalled", {}, "iframe-session");
    expect(written.slice(-2)).toEqual([
      { method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "t3-preview-page" },
      { method: "Runtime.consoleAPICalled", params: {}, sessionId: "iframe-session" },
    ]);
  });

  describe("binding lifetime", () => {
    const attachedSession = (written: Array<Record<string, unknown>>) => {
      const reply = written.find((item) => item["id"] === 2);
      return (reply?.["result"] as { sessionId: string } | undefined)?.sessionId ?? "";
    };

    const bindingTarget = (fail: (name: string) => boolean = () => false) => {
      const calls: Array<[string, string]> = [];
      // Adds wait here while `hold` is set, so a test can act before the tab answers.
      const held: Array<() => void> = [];
      const control = { hold: false, refuseRemoval: false };
      const send = rs.fn(async (method: string, params: Record<string, unknown>) => {
        const name = String(params["name"]);
        if (method === "Runtime.addBinding" || method === "Runtime.removeBinding")
          calls.push([method, name]);
        if (method === "Runtime.addBinding" && control.hold)
          await new Promise<void>((resolve) => held.push(resolve));
        if (method === "Runtime.addBinding" && fail(name)) throw new Error("add refused");
        if (method === "Runtime.removeBinding" && control.refuseRemoval)
          throw new Error("remove refused");
        return {};
      });
      const answer = async () => {
        for (const resolve of held.splice(0)) resolve();
        await settle();
      };
      return { calls, send, control, answer };
    };

    // Applies each binding command in dispatch order and replies in that order, like one debugger.
    // A held command also holds every later reply until `answer`.
    const orderedTarget = (
      outcomes: Array<"accept" | "refuse" | "hold-accept" | "hold-refuse">,
    ) => {
      const calls: Array<[string, string]> = [];
      const holds = new Set<string>();
      const held: Array<() => void> = [];
      let replies = Promise.resolve();
      const send = rs.fn((method: string, params: Record<string, unknown>) => {
        if (method !== "Runtime.addBinding" && method !== "Runtime.removeBinding")
          return Promise.resolve({});
        const name = String(params["name"]);
        calls.push([method, name]);
        const outcome = outcomes.shift() ?? "accept";
        const refused = outcome.endsWith("refuse");
        if (!refused) {
          if (method === "Runtime.addBinding") holds.add(name);
          else holds.delete(name);
        }
        const gate = outcome.startsWith("hold")
          ? new Promise<void>((resolve) => held.push(resolve))
          : undefined;
        const reply = replies.then(async () => {
          await gate;
          if (refused) throw new Error(`${method} refused`);
          return {};
        });
        replies = reply.then(
          () => {},
          () => {},
        );
        return reply;
      });
      const answer = async () => {
        for (const resolve of held.splice(0)) resolve();
        await settle();
      };
      return { calls, holds, send, answer };
    };

    // Applies each binding command in dispatch order, but replies only when the test answers it.
    const unorderedTarget = (outcomes: Array<"accept" | "refuse">) => {
      const calls: Array<[string, string]> = [];
      const holds = new Set<string>();
      const replies: Array<() => void> = [];
      const send = rs.fn((method: string, params: Record<string, unknown>) => {
        if (method !== "Runtime.addBinding" && method !== "Runtime.removeBinding")
          return Promise.resolve({});
        const name = String(params["name"]);
        calls.push([method, name]);
        const refused = outcomes.shift() === "refuse";
        if (!refused) {
          if (method === "Runtime.addBinding") holds.add(name);
          else holds.delete(name);
        }
        return new Promise((resolve, reject) =>
          replies.push(() => (refused ? reject(new Error(`${method} refused`)) : resolve({}))),
        );
      });
      const answer = async (...indexes: Array<number>) => {
        for (const index of indexes) {
          replies[index]!();
          await settle();
        }
      };
      return { calls, holds, send, answer };
    };

    const setup = async (target: { send: unknown }) => {
      const written: Array<Record<string, unknown>> = [];
      const relay = makeRelay(makeTarget(target.send as CdpRelayTarget["send"]), (raw) =>
        written.push(JSON.parse(raw)),
      );
      let nextId = 1;
      const submit = (method: string, params: Record<string, unknown>, sessionId?: string) => {
        const id = nextId++;
        relay.receive(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        return id;
      };
      const command = async (
        method: string,
        params: Record<string, unknown>,
        sessionId?: string,
      ) => {
        submit(method, params, sessionId);
        await settle();
      };
      const reply = (id: number) => written.find((message) => message["id"] === id);
      await command("Target.setAutoAttach", {});
      await command("Target.attachToTarget", { targetId: "GUEST-TARGET" });
      const extra = attachedSession(written);
      const routed = (name: string) => {
        written.length = 0;
        relay.event("Runtime.bindingCalled", { name }, undefined);
        return written.map((message) => message["sessionId"]);
      };
      return { command, extra, reply, routed, submit, written };
    };

    it("does not route a binding the tab refused to add", async () => {
      const target = bindingTarget((name) => name === "denied");
      const { command, routed, written } = await setup(target);
      await command("Runtime.addBinding", { name: "denied" }, "t3-preview-page");
      expect(written.at(-1)).toEqual(
        expect.objectContaining({ error: expect.objectContaining({ message: "add refused" }) }),
      );
      expect(routed("denied")).toEqual([]);
      await command("Runtime.addBinding", { name: "allowed" }, "t3-preview-page");
      expect(routed("allowed")).toEqual(["t3-preview-page"]);
    });

    it("keeps a refused re-registration from dropping an existing owner", async () => {
      let refuse = false;
      const target = bindingTarget(() => refuse);
      const { command, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "field" }, "t3-preview-page");
      refuse = true;
      await command("Runtime.addBinding", { name: "field" }, "t3-preview-page");
      expect(routed("field")).toEqual(["t3-preview-page"]);
    });

    it("removes a shared name from the tab only when the last owner releases it", async () => {
      const target = bindingTarget();
      const { command, extra, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "shared" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "shared" }, extra);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "shared" }, extra);
      expect(target.calls).toEqual([]);
      expect(routed("shared")).toEqual(["t3-preview-page"]);
      await command("Runtime.removeBinding", { name: "shared" }, "t3-preview-page");
      expect(target.calls).toEqual([["Runtime.removeBinding", "shared"]]);
      expect(routed("shared")).toEqual([]);
    });

    it("counts a repeated registration by one owner once", async () => {
      const target = bindingTarget();
      const { command, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "again" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "again" }, "t3-preview-page");
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "again" }, "t3-preview-page");
      expect(target.calls).toEqual([["Runtime.removeBinding", "again"]]);
      expect(routed("again")).toEqual([]);
    });

    it("keeps a name for the remaining owner after the other session detaches", async () => {
      const target = bindingTarget();
      const { command, extra, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "shared" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "shared" }, extra);
      await command("Target.detachFromTarget", { sessionId: extra });
      expect(routed("shared")).toEqual(["t3-preview-page"]);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "shared" }, "t3-preview-page");
      expect(target.calls).toEqual([["Runtime.removeBinding", "shared"]]);
    });

    it("does not record an add that detach or a removal overtook", async () => {
      const releases: Array<() => void> = [];
      const send = rs.fn(
        (method: string) =>
          new Promise<unknown>((resolve) => {
            if (method === "Runtime.addBinding") releases.push(() => resolve({}));
            else resolve({});
          }),
      );
      const written: Array<Record<string, unknown>> = [];
      const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
      relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach" }));
      relay.receive(
        JSON.stringify({
          id: 2,
          method: "Target.attachToTarget",
          params: { targetId: "GUEST-TARGET" },
        }),
      );
      await settle();
      const extra = attachedSession(written);
      relay.receive(
        JSON.stringify({
          id: 3,
          method: "Runtime.addBinding",
          params: { name: "late" },
          sessionId: extra,
        }),
      );
      relay.receive(
        JSON.stringify({ id: 4, method: "Target.detachFromTarget", params: { sessionId: extra } }),
      );
      relay.receive(
        JSON.stringify({
          id: 5,
          method: "Runtime.addBinding",
          params: { name: "undone" },
          sessionId: "t3-preview-page",
        }),
      );
      relay.receive(
        JSON.stringify({
          id: 6,
          method: "Runtime.removeBinding",
          params: { name: "undone" },
          sessionId: "t3-preview-page",
        }),
      );
      await settle();
      for (const release of releases) release();
      await settle();
      written.length = 0;
      relay.event("Runtime.bindingCalled", { name: "late" }, undefined);
      relay.event("Runtime.bindingCalled", { name: "undone" }, undefined);
      expect(written).toEqual([]);
    });

    it("keeps names owned separately apart", async () => {
      const target = bindingTarget();
      const { command, extra, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "host" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "field" }, extra);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "field" }, extra);
      expect(target.calls).toEqual([["Runtime.removeBinding", "field"]]);
      expect(routed("field")).toEqual([]);
      expect(routed("host")).toEqual(["t3-preview-page"]);
    });

    it("hands a name to an owner whose add is still pending, and removes it if that add fails", async () => {
      let refuse = false;
      const target = bindingTarget(() => refuse);
      const { command, extra, routed, written } = await setup(target);
      await command("Runtime.addBinding", { name: "handoff" }, "t3-preview-page");
      target.control.hold = true;
      await command("Runtime.addBinding", { name: "handoff" }, extra);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "handoff" }, "t3-preview-page");
      expect(target.calls).toEqual([]);
      await target.answer();
      expect(routed("handoff")).toEqual([extra]);

      target.control.hold = false;
      await command("Runtime.addBinding", { name: "dropped" }, "t3-preview-page");
      refuse = true;
      target.control.hold = true;
      await command("Runtime.addBinding", { name: "dropped" }, extra);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "dropped" }, "t3-preview-page");
      expect(target.calls).toEqual([]);
      await target.answer();
      expect(written).toContainEqual(
        expect.objectContaining({ error: expect.objectContaining({ message: "add refused" }) }),
      );
      expect(target.calls).toEqual([["Runtime.removeBinding", "dropped"]]);
      expect(routed("dropped")).toEqual([]);
    });

    it("removes a detached session's last names from the tab, including a pending one", async () => {
      const target = bindingTarget();
      const { command, extra, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "kept" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "kept" }, extra);
      await command("Runtime.addBinding", { name: "owned" }, extra);
      target.control.hold = true;
      await command("Runtime.addBinding", { name: "late" }, extra);
      target.calls.length = 0;
      await command("Target.detachFromTarget", { sessionId: extra });
      expect(target.calls).toEqual([
        ["Runtime.removeBinding", "owned"],
        ["Runtime.removeBinding", "late"],
      ]);
      await target.answer();
      expect(routed("late")).toEqual([]);
      expect(routed("owned")).toEqual([]);
      expect(routed("kept")).toEqual(["t3-preview-page"]);
    });

    it("acknowledges a removal the session does not own without forwarding it", async () => {
      const target = bindingTarget((name) => name === "denied");
      const { command, extra, written } = await setup(target);
      await command("Runtime.addBinding", { name: "denied" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "theirs" }, "t3-preview-page");
      await command("Runtime.addBinding", { name: "released" }, "t3-preview-page");
      await command("Runtime.removeBinding", { name: "released" }, "t3-preview-page");
      target.calls.length = 0;
      written.length = 0;
      await command("Runtime.removeBinding", { name: "never-added" }, "t3-preview-page");
      await command("Runtime.removeBinding", { name: "denied" }, "t3-preview-page");
      await command("Runtime.removeBinding", { name: "released" }, "t3-preview-page");
      await command("Runtime.removeBinding", { name: "theirs" }, extra);
      expect(target.calls).toEqual([]);
      expect(written.map((message) => message["result"])).toEqual([{}, {}, {}, {}]);
    });

    it("keeps the owner when the tab refuses its removal, so a retry removes it", async () => {
      const target = bindingTarget();
      const { command, routed, written } = await setup(target);
      await command("Runtime.addBinding", { name: "retry" }, "t3-preview-page");
      target.control.refuseRemoval = true;
      await command("Runtime.removeBinding", { name: "retry" }, "t3-preview-page");
      expect(written.at(-1)).toEqual(
        expect.objectContaining({ error: expect.objectContaining({ message: "remove refused" }) }),
      );
      expect(routed("retry")).toEqual(["t3-preview-page"]);
      target.control.refuseRemoval = false;
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "retry" }, "t3-preview-page");
      expect(target.calls).toEqual([["Runtime.removeBinding", "retry"]]);
      expect(routed("retry")).toEqual([]);
    });

    it("keeps routing an accepted add when the tab refuses its pipelined removal", async () => {
      const target = orderedTarget(["hold-accept", "refuse"]);
      const { command, reply, routed, submit } = await setup(target);
      const added = submit("Runtime.addBinding", { name: "kept" }, "t3-preview-page");
      const removed = submit("Runtime.removeBinding", { name: "kept" }, "t3-preview-page");
      await target.answer();
      expect(reply(added)?.["result"]).toEqual({});
      expect(reply(removed)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(target.holds.has("kept")).toBe(true);
      expect(routed("kept")).toEqual(["t3-preview-page"]);
      await command("Runtime.removeBinding", { name: "kept" }, "t3-preview-page");
      expect(target.holds.has("kept")).toBe(false);
      expect(routed("kept")).toEqual([]);
    });

    it("restores no owner when the tab refuses both an add and its pipelined removal", async () => {
      const target = orderedTarget(["hold-refuse", "refuse"]);
      const { command, reply, routed, submit } = await setup(target);
      const added = submit("Runtime.addBinding", { name: "phantom" }, "t3-preview-page");
      const removed = submit("Runtime.removeBinding", { name: "phantom" }, "t3-preview-page");
      await target.answer();
      expect(reply(added)?.["error"]).toMatchObject({ message: "Runtime.addBinding refused" });
      expect(reply(removed)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(routed("phantom")).toEqual([]);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "phantom" }, "t3-preview-page");
      expect(target.calls).toEqual([]);
      await command("Runtime.addBinding", { name: "phantom" }, "t3-preview-page");
      expect(routed("phantom")).toEqual(["t3-preview-page"]);
    });

    it("removes a name the tab kept after its last owner detached during a refused removal", async () => {
      const target = orderedTarget(["accept", "hold-refuse"]);
      const { command, extra, reply, routed, submit } = await setup(target);
      await command("Runtime.addBinding", { name: "orphan" }, extra);
      const removed = submit("Runtime.removeBinding", { name: "orphan" }, extra);
      await command("Target.detachFromTarget", { sessionId: extra });
      await target.answer();
      expect(reply(removed)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(target.calls).toEqual([
        ["Runtime.addBinding", "orphan"],
        ["Runtime.removeBinding", "orphan"],
        ["Runtime.removeBinding", "orphan"],
      ]);
      expect(target.holds.has("orphan")).toBe(false);
      expect(routed("orphan")).toEqual([]);
      target.calls.length = 0;
      await command("Runtime.removeBinding", { name: "orphan" }, "t3-preview-page");
      expect(target.calls).toEqual([]);
    });

    it("leaves a newer registration in place when a detached owner's removal is refused", async () => {
      const target = orderedTarget(["accept", "hold-refuse", "accept"]);
      const { command, extra, reply, routed, submit } = await setup(target);
      await command("Runtime.addBinding", { name: "handed" }, extra);
      const removed = submit("Runtime.removeBinding", { name: "handed" }, extra);
      await command("Target.detachFromTarget", { sessionId: extra });
      const added = submit("Runtime.addBinding", { name: "handed" }, "t3-preview-page");
      await target.answer();
      expect(reply(removed)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(reply(added)?.["result"]).toEqual({});
      expect(target.calls).toHaveLength(3);
      expect(target.holds.has("handed")).toBe(true);
      expect(routed("handed")).toEqual(["t3-preview-page"]);
      await command("Runtime.removeBinding", { name: "handed" }, "t3-preview-page");
      expect(target.holds.has("handed")).toBe(false);
    });

    it.each(["the same session", "another session"])(
      "lets a newer release by %s outlast an older refused removal",
      async (releasedBy) => {
        const target = orderedTarget(["accept", "hold-refuse", "accept", "accept"]);
        const { command, extra, reply, routed, submit } = await setup(target);
        const other = releasedBy === "the same session" ? "t3-preview-page" : extra;
        await command("Runtime.addBinding", { name: "stale" }, "t3-preview-page");
        const refused = submit("Runtime.removeBinding", { name: "stale" }, "t3-preview-page");
        const added = submit("Runtime.addBinding", { name: "stale" }, other);
        const released = submit("Runtime.removeBinding", { name: "stale" }, other);
        await target.answer();
        expect(reply(refused)?.["error"]).toMatchObject({
          message: "Runtime.removeBinding refused",
        });
        expect(reply(added)?.["result"]).toEqual({});
        expect(reply(released)?.["result"]).toEqual({});
        expect(target.holds.has("stale")).toBe(false);
        expect(routed("stale")).toEqual([]);
        await command("Runtime.addBinding", { name: "stale" }, extra);
        expect(routed("stale")).toEqual([extra]);
        await command("Runtime.removeBinding", { name: "stale" }, extra);
        expect(target.holds.has("stale")).toBe(false);
        expect(routed("stale")).toEqual([]);
      },
    );

    it("keeps the owner when the tab refuses its older and newer removals", async () => {
      const target = orderedTarget(["accept", "hold-refuse", "refuse", "refuse"]);
      const { command, reply, routed, submit } = await setup(target);
      await command("Runtime.addBinding", { name: "held" }, "t3-preview-page");
      submit("Runtime.removeBinding", { name: "held" }, "t3-preview-page");
      const added = submit("Runtime.addBinding", { name: "held" }, "t3-preview-page");
      const released = submit("Runtime.removeBinding", { name: "held" }, "t3-preview-page");
      await target.answer();
      expect(reply(added)?.["error"]).toMatchObject({ message: "Runtime.addBinding refused" });
      expect(reply(released)?.["error"]).toMatchObject({
        message: "Runtime.removeBinding refused",
      });
      expect(target.holds.has("held")).toBe(true);
      expect(routed("held")).toEqual(["t3-preview-page"]);
      await command("Runtime.removeBinding", { name: "held" }, "t3-preview-page");
      expect(target.holds.has("held")).toBe(false);
      expect(routed("held")).toEqual([]);
    });

    it.each(["hold-accept", "hold-refuse"] as const)(
      "keeps a release acknowledged beside another owner final after an older removal (%s)",
      async (older) => {
        const target = orderedTarget(["accept", older, "accept", "accept"]);
        const { command, extra, reply, routed, submit } = await setup(target);
        await command("Runtime.addBinding", { name: "final" }, "t3-preview-page");
        submit("Runtime.removeBinding", { name: "final" }, "t3-preview-page");
        submit("Runtime.addBinding", { name: "final" }, "t3-preview-page");
        submit("Runtime.addBinding", { name: "final" }, extra);
        const released = submit("Runtime.removeBinding", { name: "final" }, "t3-preview-page");
        await target.answer();
        expect(reply(released)?.["result"]).toEqual({});
        expect(target.holds.has("final")).toBe(true);
        expect(routed("final")).toEqual([extra]);
        await command("Runtime.removeBinding", { name: "final" }, extra);
        expect(target.calls.map(([method]) => method)).toEqual([
          "Runtime.addBinding",
          "Runtime.removeBinding",
          "Runtime.addBinding",
          "Runtime.addBinding",
          "Runtime.removeBinding",
        ]);
        expect(target.holds.has("final")).toBe(false);
        expect(routed("final")).toEqual([]);
      },
    );

    it("keeps a repeated release final when the tab refuses the first one", async () => {
      const target = orderedTarget(["accept", "hold-refuse", "accept"]);
      const { command, reply, routed, submit } = await setup(target);
      await command("Runtime.addBinding", { name: "twice" }, "t3-preview-page");
      const first = submit("Runtime.removeBinding", { name: "twice" }, "t3-preview-page");
      const second = submit("Runtime.removeBinding", { name: "twice" }, "t3-preview-page");
      await target.answer();
      expect(reply(first)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(reply(second)?.["result"]).toEqual({});
      expect(routed("twice")).toEqual([]);
      expect(target.calls).toHaveLength(3);
      expect(target.holds.has("twice")).toBe(false);
    });

    it.each([
      { outcomes: ["hold-refuse", "accept", "accept"], lastRelease: "extra" },
      { outcomes: ["hold-accept", "refuse", "refuse", "accept"], lastRelease: "page" },
    ] as const)(
      "removes a name whose late add lands after every owner let go ($lastRelease released first)",
      async ({ outcomes, lastRelease }) => {
        const target = orderedTarget([...outcomes]);
        const { extra, routed, submit } = await setup(target);
        const first = lastRelease === "extra" ? extra : "t3-preview-page";
        submit("Runtime.addBinding", { name: "late" }, "t3-preview-page");
        submit("Runtime.addBinding", { name: "late" }, extra);
        submit("Runtime.removeBinding", { name: "late" }, first);
        if (lastRelease === "page") submit("Runtime.removeBinding", { name: "late" }, extra);
        await target.answer();
        expect(target.calls.at(-1)).toEqual(["Runtime.removeBinding", "late"]);
        expect(target.holds.has("late")).toBe(false);
        expect(routed("late")).toEqual([]);
      },
    );

    it("removes a name whose add succeeds after its newer removal was refused, with replies reversed", async () => {
      const target = unorderedTarget(["refuse", "accept", "accept", "refuse", "accept"]);
      const { reply, routed, submit } = await setup(target);
      const page = "t3-preview-page";
      submit("Runtime.addBinding", { name: "late" }, page);
      submit("Runtime.removeBinding", { name: "late" }, page);
      const added = submit("Runtime.addBinding", { name: "late" }, page);
      const refused = submit("Runtime.removeBinding", { name: "late" }, page);
      const released = submit("Runtime.removeBinding", { name: "late" }, page);
      await settle();
      expect(reply(released)?.["result"]).toEqual({});
      // The tab kept the second add, and the only removal still pending when it succeeded predates it.
      await target.answer(3, 2, 1, 0);
      expect(reply(refused)?.["error"]).toMatchObject({ message: "Runtime.removeBinding refused" });
      expect(reply(added)?.["result"]).toEqual({});
      expect(target.calls).toHaveLength(5);
      expect(target.calls.at(-1)).toEqual(["Runtime.removeBinding", "late"]);
      await target.answer(4);
      expect(target.holds.has("late")).toBe(false);
      expect(routed("late")).toEqual([]);
    });

    it("retries a detached owner's refused cleanup only once", async () => {
      const target = orderedTarget(["accept", "refuse", "refuse"]);
      const { command, extra, routed } = await setup(target);
      await command("Runtime.addBinding", { name: "stuck" }, extra);
      await command("Target.detachFromTarget", { sessionId: extra });
      expect(target.calls).toEqual([
        ["Runtime.addBinding", "stuck"],
        ["Runtime.removeBinding", "stuck"],
        ["Runtime.removeBinding", "stuck"],
      ]);
      expect(routed("stuck")).toEqual([]);
      await command("Runtime.addBinding", { name: "stuck" }, "t3-preview-page");
      expect(routed("stuck")).toEqual(["t3-preview-page"]);
      await command("Runtime.removeBinding", { name: "stuck" }, "t3-preview-page");
      expect(target.holds.has("stuck")).toBe(false);
    });
  });

  it("delivers page events after the frame-tree snapshot only once Playwright has its reply", async () => {
    let answerFrameTree = () => {};
    let relay: CdpRelayConnection | undefined;
    const send = rs.fn<CdpRelayTarget["send"]>((method, _params, _sessionId, _owner, received) => {
      if (method !== "Page.getFrameTree") return Promise.resolve({ method });
      return new Promise((resolve) => {
        answerFrameTree = () => {
          received?.();
          relay!.event("Page.frameNavigated", { frame: { id: "F" } }, "");
          resolve({ frameTree: { frame: { id: "F" } } });
        };
      });
    });
    const written: Array<Record<string, unknown>> = [];
    relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    await settle();
    const page = (id: number, method: string) =>
      relay!.receive(JSON.stringify({ id, method, sessionId: "t3-preview-page" }));
    page(2, "Page.getFrameTree");
    page(3, "Runtime.enable");
    page(4, "Inspector.enable");
    await settle();
    // Crash detection stays live; other page commands wait for the snapshot reply.
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "Page.getFrameTree",
      "Inspector.enable",
    ]);
    written.length = 0;
    answerFrameTree();
    await settle();
    expect(written.slice(0, 2)).toEqual([
      { id: 2, result: { frameTree: { frame: { id: "F" } } }, sessionId: "t3-preview-page" },
      {
        method: "Page.frameNavigated",
        params: { frame: { id: "F" } },
        sessionId: "t3-preview-page",
      },
    ]);
    expect(send.mock.calls.map(([method]) => method)).toContain("Runtime.enable");
  });
});

describe("CDP relay extra sessions", () => {
  it("gives a second page session the page's commands and events", async () => {
    const send = rs.fn<CdpRelayTarget["send"]>(async () => ({}));
    const written: Array<Record<string, unknown>> = [];
    const nativeAcks: Array<number> = [];
    const relay = makeRelay(
      makeTarget(send, undefined, (frameId) => nativeAcks.push(frameId)),
      (raw) => written.push(JSON.parse(raw)),
    );
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(JSON.stringify({ id: 2, method: "Target.attachToBrowserTarget" }));
    await settle();
    const browserSession = (written.find((m) => m["id"] === 2)!["result"] as { sessionId: string })
      .sessionId;
    relay.receive(
      JSON.stringify({
        id: 3,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET", flatten: true },
        sessionId: browserSession,
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 4,
        method: "Target.attachToTarget",
        params: { targetId: "SOMETHING-ELSE" },
        sessionId: browserSession,
      }),
    );
    await settle();
    const extra = (written.find((m) => m["id"] === 3)!["result"] as { sessionId: string })
      .sessionId;
    expect(written.find((m) => m["id"] === 4)).toHaveProperty("error");
    relay.receive(JSON.stringify({ id: 5, method: "Page.startScreencast", sessionId: extra }));
    await settle();
    expect(send).toHaveBeenLastCalledWith("Page.startScreencast", {}, undefined, extra);
    written.length = 0;
    const frame = (frameId: number) =>
      relay.event("Page.screencastFrame", { data: "x", sessionId: frameId }, undefined);
    const ack = (sessionId: string, frameId: number) =>
      relay.receive(
        JSON.stringify({
          id: 6,
          method: "Page.screencastFrameAck",
          params: { sessionId: frameId },
          sessionId,
        }),
      );
    const delivered = () => {
      const frames = written
        .filter((m) => m["method"])
        .map((m) => [m["sessionId"], (m["params"] as { sessionId?: number }).sessionId]);
      written.length = 0;
      return frames;
    };
    frame(1);
    expect(delivered()).toEqual([
      ["t3-preview-page", 1],
      [extra, 1],
    ]);
    // A session that has not acknowledged its frame gets only the newest one, on its ack.
    for (let i = 2; i < 100; i++) frame(i);
    expect(delivered()).toEqual([]);
    // Frames every session is busy for stay unacknowledged, so Chromium pauses at its in-flight limit.
    expect(nativeAcks).toEqual([1]);
    ack(extra, 1);
    await settle();
    expect(delivered()).toEqual([[extra, 99]]);
    // Each consumer ack lets Chromium send one more frame.
    expect(nativeAcks).toEqual([1, 2]);
    ack(extra, 99);
    await settle();
    expect(delivered()).toEqual([]);
    expect(nativeAcks).toEqual([1, 2, 3]);
    frame(100);
    expect(delivered()).toEqual([[extra, 100]]);
    ack(extra, 99);
    await settle();
    frame(101);
    expect(delivered()).toEqual([]);
    expect(send.mock.calls.some(([method]) => method === "Page.screencastFrameAck")).toBe(false);
    // A restart keeps the unacknowledged frame's slot until its own acknowledgement.
    relay.receive(JSON.stringify({ id: 7, method: "Page.stopScreencast", sessionId: extra }));
    relay.receive(JSON.stringify({ id: 8, method: "Page.startScreencast", sessionId: extra }));
    await settle();
    delivered();
    frame(102);
    expect(delivered()).toEqual([]);
    ack(extra, 100);
    await settle();
    expect(delivered()).toEqual([[extra, 102]]);
    // Other events still reach a session while its frame is unacknowledged.
    relay.event("Page.loadEventFired", { timestamp: 1 }, undefined);
    expect(delivered().map(([session]) => session)).toEqual(["t3-preview-page", extra]);
    // Playwright frees a detached session on the event, which Chromium sends once and first.
    for (const id of [9, 10])
      relay.receive(
        JSON.stringify({
          id,
          method: "Target.detachFromTarget",
          params: { sessionId: extra },
          sessionId: browserSession,
        }),
      );
    await settle();
    const [detached, ...responses] = written;
    expect(detached).toEqual({
      method: "Target.detachedFromTarget",
      params: { sessionId: extra },
      sessionId: browserSession,
    });
    expect(responses.toSorted((left, right) => Number(left["id"]) - Number(right["id"]))).toEqual([
      { id: 9, result: {}, sessionId: browserSession },
      { id: 10, result: {}, sessionId: browserSession },
    ]);
  });
});

describe("CDP relay downloads", () => {
  it("captures preview downloads without changing the default browser context", async () => {
    const send = rs.fn(async () => ({}));
    const directories: Array<string | null> = [];
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(
      makeTarget(send, (directory) => directories.push(directory)),
      (raw) => written.push(JSON.parse(raw)),
    );
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Browser.setDownloadBehavior",
        params: {
          behavior: "allowAndName",
          browserContextId: "t3-preview",
          downloadPath: "/srv/artifacts",
          eventsEnabled: true,
        },
      }),
    );
    await settle();
    expect(directories).toEqual(["/srv/artifacts"]);
    expect(send.mock.calls).toEqual([
      ["Page.setDownloadBehavior", { behavior: "default" }, undefined],
    ]);
    written.length = 0;
    relay.event("Page.downloadWillBegin", { guid: "g1", suggestedFilename: "r.csv" }, "");
    relay.event("Page.downloadProgress", { guid: "g1", state: "completed" }, "");
    expect(written).toEqual([
      { method: "Browser.downloadWillBegin", params: { guid: "g1", suggestedFilename: "r.csv" } },
      { method: "Browser.downloadProgress", params: { guid: "g1", state: "completed" } },
    ]);
  });
});

describe("CDP relay payload budget", () => {
  // 2,048 references to one 40 KiB string: about 80 MiB once serialized, little memory here.
  const oversized = Array(2048).fill("x".repeat(40 * 1024));

  it("fails only an oversized reply and still returns a large screenshot", async () => {
    const screenshot = "A".repeat(16 * 1024 * 1024);
    const send = rs.fn(async (method: string) =>
      method === "DOM.getDocument" ? { nodes: oversized } : { data: screenshot },
    );
    const written: Array<Record<string, unknown>> = [];
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(
      JSON.stringify({ id: 1, method: "DOM.getDocument", sessionId: "t3-preview-page" }),
    );
    relay.receive(
      JSON.stringify({ id: 2, method: "Page.captureScreenshot", sessionId: "t3-preview-page" }),
    );
    await settle();

    const replies = written.map(({ id, error, result }) => ({
      id,
      error,
      size: (result as { data?: string } | undefined)?.data?.length,
    }));
    expect(replies).toEqual([
      { id: 1, error: { code: -32000, message: "CDP payload too large" }, size: undefined },
      { id: 2, error: undefined, size: screenshot.length },
    ]);
  });

  it.each([{ args: oversized }])(
    "closes instead of dropping an oversized event (%#)",
    async ({ args }) => {
      const written: Array<Record<string, unknown>> = [];
      const close = rs.fn();
      const relay = createCdpRelayConnection(
        makeTarget(rs.fn()),
        (raw) => written.push(JSON.parse(raw)),
        close,
      );
      relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
      await settle();
      written.length = 0;

      relay.event("Runtime.consoleAPICalled", { args }, "");
      relay.event("Page.loadEventFired", { timestamp: 1 }, "");

      relay.receive(JSON.stringify({ id: 2, method: "Target.setAutoAttach" }));
      expect(close).toHaveBeenCalledOnce();
      expect(written.map((message) => message["method"])).toEqual([]);
    },
  );
});

describe("CDP relay reconnects", () => {
  it("reports the page's default execution context to every connection", async () => {
    // Electron keeps one debugger attached, so Runtime stays enabled after a client drops,
    // and the native Runtime.enable announces contexts again only after Runtime.disable.
    let runtimeEnabled = false;
    let current: CdpRelayConnection | undefined;
    const context = {
      context: { id: 1, origin: "null", name: "", auxData: { isDefault: true, frameId: "F" } },
    };
    const send = rs.fn(async (method: string) => {
      if (method === "Runtime.disable") runtimeEnabled = false;
      if (method === "Runtime.enable" && !runtimeEnabled) {
        runtimeEnabled = true;
        current!.event("Runtime.executionContextCreated", context, "");
      }
      return {};
    });
    const connect = async () => {
      const written: Array<Record<string, unknown>> = [];
      current = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
      current.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
      await settle();
      current.receive(
        JSON.stringify({ id: 2, method: "Runtime.enable", sessionId: "t3-preview-page" }),
      );
      await settle();
      return written.filter((m) => m["method"] === "Runtime.executionContextCreated");
    };
    const expected = [
      {
        method: "Runtime.executionContextCreated",
        params: context,
        sessionId: "t3-preview-page",
      },
    ];
    expect(await connect()).toEqual(expected);
    expect(await connect()).toEqual(expected);
  });

  it("skips Network and Runtime events for extra page sessions that never enabled those domains", async () => {
    const written: Array<Record<string, unknown>> = [];
    const send = rs.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    relay.receive(
      JSON.stringify({
        id: 3,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    await settle();
    const extraA = written.find((m) => m["id"] === 2)?.["result"] as { sessionId: string };
    const extraB = written.find((m) => m["id"] === 3)?.["result"] as { sessionId: string };
    relay.receive(JSON.stringify({ id: 4, method: "Network.enable", sessionId: extraA.sessionId }));
    await settle();
    written.length = 0;

    relay.event("Network.requestWillBeSent", { requestId: "r1" }, "");
    relay.event("Runtime.consoleAPICalled", { args: [] }, "");
    relay.event("Page.loadEventFired", { timestamp: 1 }, "");

    const bySession = (method: string) =>
      written.filter((m) => m["method"] === method).map((m) => m["sessionId"]);
    expect(bySession("Network.requestWillBeSent")).toEqual(["t3-preview-page", extraA.sessionId]);
    expect(bySession("Runtime.consoleAPICalled")).toEqual(["t3-preview-page"]);
    expect(bySession("Page.loadEventFired")).toEqual([
      "t3-preview-page",
      extraA.sessionId,
      extraB.sessionId,
    ]);
  });

  it("sends a binding's calls only to the page sessions that added it", async () => {
    const written: Array<Record<string, unknown>> = [];
    const send = rs.fn(async () => ({}));
    const relay = makeRelay(makeTarget(send), (raw) => written.push(JSON.parse(raw)));
    relay.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: {} }));
    relay.receive(
      JSON.stringify({
        id: 2,
        method: "Target.attachToTarget",
        params: { targetId: "GUEST-TARGET" },
      }),
    );
    await settle();
    const extra = written.find((m) => m["id"] === 2)?.["result"] as { sessionId: string };
    const addBinding = (id: number, name: string, sessionId: string) =>
      relay.receive(
        JSON.stringify({ id, method: "Runtime.addBinding", params: { name }, sessionId }),
      );
    addBinding(3, "pageBinding", "t3-preview-page");
    addBinding(4, "extraBinding", extra.sessionId);
    await settle();
    written.length = 0;

    relay.event("Runtime.bindingCalled", { name: "extraBinding", payload: "" }, "");
    relay.event("Runtime.bindingCalled", { name: "pageBinding", payload: "" }, "");
    relay.event("Runtime.bindingCalled", { name: "unknown", payload: "" }, "");

    expect(written.map((m) => [(m["params"] as { name: string }).name, m["sessionId"]])).toEqual([
      ["extraBinding", extra.sessionId],
      ["pageBinding", "t3-preview-page"],
    ]);
  });
});
