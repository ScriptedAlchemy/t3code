import { createRef, useImperativeHandle } from "react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import { expect, it, rs } from "@rstest/core";

import { act, render } from "../../../test/render.tsx";

const mocks = rs.hoisted(() => ({ consume: rs.fn(), canManage: rs.fn() }));
rs.mock("../../state/session", () => ({
  readEnvironmentScope: mocks.canManage,
  useEnvironmentScope: () => true,
}));
rs.mock("../../state/server", () => ({ serverEnvironment: { consumeResetCredit: {} } }));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.consume }));
rs.mock("../../hooks/useSettings", () => ({ usePrimarySettings: rs.fn() }));
rs.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
rs.mock("./UsageLimitsPooled", () => ({ UsageLimitsPooled: () => null }));

import { useResetCredit } from "./UsageLimits";

const environmentId = EnvironmentId.make("reset-environment");
const input = { instanceId: ProviderInstanceId.make("codex") };
const success = { _tag: "Success", value: { outcome: "reset" } } as const;
type Result = typeof success | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };

function setup() {
  mocks.consume.mockReset().mockResolvedValue(success);
  mocks.canManage.mockReset().mockReturnValue(true);
  const ref = createRef<ReturnType<typeof useResetCredit>>();
  function Probe() {
    const value = useResetCredit(environmentId, input);
    useImperativeHandle(ref, () => value);
    return null;
  }
  return {
    Probe,
    get value() {
      if (ref.current === null) throw new Error("Reset-credit hook was not mounted");
      return ref.current;
    },
  };
}

it.each(["success", "failure", "rejection"] as const)(
  "coalesces overlapping redemptions and permits a new attempt after %s",
  async (outcome) => {
    const fixture = setup();
    await using _screen = await render(<fixture.Probe />);
    let resolve!: (value: Result) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<Result>((complete, fail) => {
      resolve = complete;
      reject = fail;
    });
    const pending = { promise, resolve, reject };
    mocks.consume.mockReturnValueOnce(pending.promise);
    const attempts: Array<ReturnType<typeof fixture.value.redeem>> = [];
    await act(() => {
      attempts.push(fixture.value.redeem(), fixture.value.redeem());
    });
    expect(mocks.consume).toHaveBeenCalledTimes(1);
    expect(mocks.consume).toHaveBeenCalledWith({ environmentId, input });
    expect(await attempts[1]).toBeUndefined();
    expect(fixture.value.busyKey).not.toBeNull();

    const message =
      outcome === "success"
        ? "Reset applied. Your windows have cleared."
        : outcome === "failure"
          ? "Denied"
          : "Could not use the reset credit.";
    await act(async () => {
      if (outcome === "rejection") pending.reject(new Error("Disconnected"));
      else if (outcome === "failure") {
        pending.resolve({ _tag: "Failure", cause: Cause.fail(new Error("Denied")) });
      } else pending.resolve(success);
      expect(await attempts[0]).toEqual({ reset: outcome === "success", message });
    });
    expect(fixture.value.busyKey).toBeNull();
    expect(fixture.value.status).toBe(message);

    mocks.canManage.mockReturnValue(false);
    await act(async () => {
      expect(await fixture.value.redeem()).toBeUndefined();
    });
    expect(mocks.consume).toHaveBeenCalledTimes(1);
    mocks.canManage.mockReturnValue(true);
    await act(async () => {
      expect(await fixture.value.redeem()).toEqual({
        reset: true,
        message: "Reset applied. Your windows have cleared.",
      });
    });
    expect(mocks.consume).toHaveBeenCalledTimes(2);
    expect(fixture.value.busyKey).toBeNull();
  },
);
