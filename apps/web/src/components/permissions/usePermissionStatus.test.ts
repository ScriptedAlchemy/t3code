import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { createPermissionPoller } from "./usePermissionStatus";

describe("createPermissionPoller", () => {
  beforeEach(() => {
    rs.useFakeTimers();
  });
  afterEach(() => {
    rs.useRealTimers();
  });

  it("checks on subscribe and on every interval, publishing each result", async () => {
    const onChange = rs.fn();
    let granted = false;
    const check = rs.fn(async () => ({ screen: granted }));
    const poller = createPermissionPoller(check, { screen: false });
    const stop = poller.subscribe(onChange);

    await rs.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    granted = true;
    await rs.advanceTimersByTimeAsync(1500);
    expect(check).toHaveBeenCalledTimes(2);
    expect(poller.getSnapshot()).toEqual({ status: { screen: true }, error: null });
    expect(onChange).toHaveBeenCalledTimes(2);

    stop();
    await rs.advanceTimersByTimeAsync(3000);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
