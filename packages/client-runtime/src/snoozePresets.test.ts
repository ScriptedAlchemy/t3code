import { describe, expect, it } from "@rstest/core";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import { applySnoozePresetEdit } from "./snoozePresetRules.ts";
import { snoozeAmountChoices, snoozeTimeChoices, splitMinutes } from "./snoozePresets.ts";

const inHour: SnoozePresetSetting = { kind: "after", minutes: 60 };
const morning: SnoozePresetSetting = { kind: "at", day: "tomorrow", time: "09:00" };

describe("snooze presets", () => {
  it("edits the option the user opened in what the environment holds now", () => {
    expect(
      applySnoozePresetEdit([inHour, morning], morning, { ...morning, time: "10:00" }),
    ).toEqual([inHour, { ...morning, time: "10:00" }]);
    expect(applySnoozePresetEdit([inHour, morning], inHour, null)).toEqual([morning]);
    // Another device removed it meanwhile: nothing is saved, so it does not come back.
    expect(applySnoozePresetEdit([morning], inHour, { kind: "after", minutes: 120 })).toBeNull();
  });

  it("offers the option's own amount and time among the native choices", () => {
    expect(splitMinutes(90)).toEqual({ amount: 90, unit: "minutes" });
    expect(snoozeAmountChoices("minutes", 90)).toContain(90);
    expect(snoozeTimeChoices("07:15")).toContain("07:15");
    expect(snoozeTimeChoices("09:00")).toHaveLength(48);
  });
});
