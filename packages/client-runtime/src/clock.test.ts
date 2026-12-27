import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  deadlineStore,
  durationClock,
  recordServerClock,
  secondTick,
  toServerClock,
} from "./clock.ts";

describe("deadlineStore", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("flips once at the deadline and notifies every subscriber from one timer", () => {
    rs.useFakeTimers({ now: 10_000 });
    const store = deadlineStore(10_500);
    const first = rs.fn();
    const second = rs.fn();
    const unsubscribeFirst = store.subscribe(first);
    const unsubscribeSecond = deadlineStore(10_500).subscribe(second);
    expect(rs.getTimerCount()).toBe(1);
    expect(store.getSnapshot()).toBe(false);

    rs.advanceTimersByTime(499);
    expect(store.getSnapshot()).toBe(false);
    rs.advanceTimersByTime(1);
    expect(store.getSnapshot()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(rs.getTimerCount()).toBe(0);
    unsubscribeFirst();
    unsubscribeSecond();
  });
});

describe("secondTick", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("advances on wall-clock second boundaries", () => {
    rs.useFakeTimers({ now: 5_250 });
    const listener = rs.fn();
    const unsubscribe = secondTick.subscribe(listener);
    expect(secondTick.getSnapshot()).toBe(5_000);
    rs.advanceTimersByTime(749);
    expect(listener).not.toHaveBeenCalled();
    rs.advanceTimersByTime(1);
    expect(secondTick.getSnapshot()).toBe(6_000);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(rs.getTimerCount()).toBe(0);
  });
});

describe("server clock", () => {
  const HOUR = 3_600_000;

  afterEach(() => {
    rs.useRealTimers();
  });

  it.each([
    ["ahead", HOUR],
    ["behind", -HOUR],
  ])("times a duration the host started while its clock runs %s", (name, skewMs) => {
    const now = 10 * HOUR;
    rs.useFakeTimers({ now });
    const environmentId = EnvironmentId.make(`duration-${name}`);
    const startedAtMs = now + skewMs;
    recordServerClock(environmentId, {
      serverTimeMs: startedAtMs,
      requestedAtMs: now,
      receivedAtMs: now,
    });
    const clock = durationClock(environmentId, startedAtMs);
    const elapsedMs = () => clock.getSnapshot() - startedAtMs;
    const listener = rs.fn();
    const unsubscribe = clock.subscribe(listener);

    rs.advanceTimersByTime(300);
    expect(elapsedMs()).toBe(300);
    expect(listener).toHaveBeenCalledTimes(3);

    rs.advanceTimersByTime(9_700);
    expect(elapsedMs()).toBe(10_000);
    listener.mockClear();
    rs.advanceTimersByTime(2_500);
    expect(elapsedMs()).toBe(12_000);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("counts from a host clock running ahead, minus only the reply's latency", () => {
    const environmentId = EnvironmentId.make("ahead");
    recordServerClock(environmentId, {
      serverTimeMs: HOUR + 1_000,
      requestedAtMs: 900,
      receivedAtMs: 1_050,
    });
    expect(toServerClock(environmentId, 2_050)).toBe(HOUR + 2_000);
  });

  it("counts from a host clock running behind, minus only the request's latency", () => {
    const environmentId = EnvironmentId.make("behind");
    recordServerClock(environmentId, {
      serverTimeMs: 1_000,
      requestedAtMs: HOUR + 900,
      receivedAtMs: HOUR + 1_050,
    });
    expect(toServerClock(environmentId, HOUR + 1_900)).toBe(2_000);
  });
});
