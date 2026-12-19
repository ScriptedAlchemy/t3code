import type { ActivityScope } from "@t3tools/plugin-api/ui";
import { expect, it, vi } from "vite-plus/test";

import {
  createOperatorActivitySource,
  operatorActionKind,
  type OperatorSignals,
} from "./operatorActivity";

const scope: ActivityScope = { environmentId: "remote", projectId: "project", threadId: "thread" };

function activitySource(owner: ActivityScope, generation: string | null = "generation") {
  let publish: (signals: OperatorSignals) => void = () => {
    throw new Error("The observer has not started");
  };
  const stop = vi.fn();
  const start = vi.fn((update: typeof publish) => {
    publish = update;
    return stop;
  });
  return {
    source: createOperatorActivitySource(owner, generation, start),
    publish: (signals: OperatorSignals) => publish(signals),
    start,
    stop,
  };
}

it.each(["environmentId", "projectId", "threadId"] as const)(
  "clears retained focus, composing, and action snapshots when %s changes",
  (field) => {
    const previous = activitySource(scope);
    const retargetedScope = { ...scope, [field]: "other" };
    expect(previous.source.matches(scope, "generation")).toBe(true);
    expect(previous.source.matches(retargetedScope, "generation")).toBe(false);

    const release = previous.source.observe();
    const readPrevious = previous.source.read;
    previous.publish({ operatorPresence: "focused", operatorActivity: { kind: "focused" } });
    expect(readPrevious().operatorPresence).toBe("focused");
    previous.publish({ operatorPresence: "composing", operatorActivity: { kind: "sent" } });
    expect(readPrevious()).toEqual({
      operatorPresence: "composing",
      operatorActivity: { kind: "sent" },
    });

    release?.();
    expect(readPrevious()).toEqual({});
    expect(previous.stop).toHaveBeenCalledOnce();

    const next = activitySource(retargetedScope);
    const releaseNext = next.source.observe();
    expect(next.source.read()).toEqual({});
    previous.publish({ operatorPresence: "composing", operatorActivity: { kind: "approved" } });
    expect(readPrevious()).toEqual({});
    expect(next.source.read()).toEqual({});

    next.publish({ operatorPresence: "focused" });
    expect(next.source.read()).toEqual({ operatorPresence: "focused" });
    releaseNext?.();
    expect(next.source.read()).toEqual({});
  },
);

it("keeps unavailable generations empty and starts replacements with fresh signals", () => {
  const previous = activitySource(scope);
  const release = previous.source.observe();
  previous.publish({ operatorPresence: "composing" });
  expect(previous.source.matches(scope, null)).toBe(false);
  expect(previous.source.matches(scope, "replacement")).toBe(false);
  release?.();

  const unavailable = activitySource(scope, null);
  expect(unavailable.source.observe()).toBeUndefined();
  expect(unavailable.start).not.toHaveBeenCalled();
  expect(unavailable.source.read()).toEqual({});

  const replacement = activitySource(scope, "replacement");
  const releaseReplacement = replacement.source.observe();
  expect(replacement.source.read()).toEqual({});
  replacement.publish({ operatorPresence: "focused" });
  expect(previous.source.read()).toEqual({});
  releaseReplacement?.();
});

it("preserves the activity snapshot identity until its kind or destination changes", () => {
  const activity = activitySource(scope);
  const listener = vi.fn();
  const unsubscribe = activity.source.subscribe(listener);
  const release = activity.source.observe();
  activity.publish({ operatorActivity: { kind: "file", path: "src/one.ts" } });
  const original = activity.source.read();
  activity.publish({ operatorActivity: { kind: "file", path: "src/one.ts" } });
  expect(activity.source.read()).toBe(original);
  expect(listener).toHaveBeenCalledOnce();
  activity.publish({ operatorActivity: { kind: "file", path: "src/two.ts" } });
  expect(activity.source.read()).not.toBe(original);
  expect(listener).toHaveBeenCalledTimes(2);
  unsubscribe();
  release?.();
});

it("accepts only successful send and approval activity from action events", () => {
  const action = (detail: unknown) => new CustomEvent("t3:operator-action", { detail });
  expect(operatorActionKind(action({ kind: "sent" }))).toBe("sent");
  expect(operatorActionKind(action({ kind: "approved" }))).toBe("approved");
  expect(operatorActionKind(action({ kind: "composing" }))).toBeUndefined();
  expect(operatorActionKind(action("sent"))).toBeUndefined();
  expect(operatorActionKind(new Event("t3:operator-action"))).toBeUndefined();
});
