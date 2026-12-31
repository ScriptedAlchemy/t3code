// A native client edits one snooze option at a time, applied to what the environment holds when it
// saves, while another device can change or remove that same option. snoozePresetRules.ts decides;
// the other device and the user are modeled.
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import { applySnoozePresetEdit, snoozePresetKey } from "./snoozePresetRules.ts";

const inHour: SnoozePresetSetting = { kind: "after", minutes: 60 };
const inTwo: SnoozePresetSetting = { kind: "after", minutes: 120 };
const morning: SnoozePresetSetting = { kind: "at", day: "tomorrow", time: "09:00" };

let saved: ReadonlyArray<SnoozePresetSetting> = [inHour, morning];
/** The option the editor shows, as the user picked it. */
let editing: SnoozePresetSetting | null = null;
/** An option another device removed came back through this client's save. */
let resurrected = false;
let removedElsewhere: string | null = null;

export const userOpensOption = () => {
  if (editing === null) editing = saved[0] ?? null;
};
export const otherDeviceRemovesIt = () => {
  const first = saved[0];
  if (!first) return;
  removedElsewhere = snoozePresetKey(first);
  saved = saved.slice(1);
};
export const userChangesIt = () => {
  if (editing === null) return;
  const next = applySnoozePresetEdit(saved, editing, inTwo);
  editing = null;
  if (next === null) return;
  if (removedElsewhere !== null && !saved.some((p) => snoozePresetKey(p) === removedElsewhere))
    if (next.length > saved.length) resurrected = true;
  saved = next;
};

/** A save never brings back an option another device removed. */
export const neverBringsBackARemovedOption = () => !resurrected;
