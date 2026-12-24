import { afterEach, describe, expect, it, rs } from "@rstest/core";

const navigation = rs.hoisted(() => ({
  navigate: rs.fn(),
  ready: true,
  queue: [] as Array<() => void>,
}));
const optOut = rs.hoisted(() => ({ optedOut: new Set<string>() }));

rs.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: navigation,
  whenRootNavigationReady: (navigate: () => void) =>
    navigation.ready ? navigate() : navigation.queue.push(navigate),
}));
rs.mock("./connectOnboardingOptOut", () => ({
  isConnectOnboardingOptedOut: (accountId: string) =>
    Promise.resolve(optOut.optedOut.has(accountId)),
}));

import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";

afterEach(() => {
  clearConnectOnboardingRequest();
  optOut.optedOut.clear();
  navigation.navigate.mockReset();
  navigation.ready = true;
  navigation.queue.length = 0;
  rs.useRealTimers();
});

describe("requestConnectOnboarding", () => {
  it("presents the sheet after the settle delay", async () => {
    rs.useFakeTimers();
    requestConnectOnboarding("account-1");
    await rs.advanceTimersByTimeAsync(599);
    expect(navigation.navigate).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(1);
    expect(navigation.navigate).toHaveBeenCalledExactlyOnceWith("ConnectOnboarding");
  });

  it("skips accounts that opted out", async () => {
    rs.useFakeTimers();
    optOut.optedOut.add("account-1");
    requestConnectOnboarding("account-1");
    await rs.runAllTimersAsync();
    expect(navigation.navigate).not.toHaveBeenCalled();
  });
});
