// snoozePresets.tla.ts model-checks this function, so this file imports nothing at runtime.
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

/** A preset's identity: its kind and value, which is all that tells two options apart. */
export const snoozePresetKey = (preset: SnoozePresetSetting) =>
  preset.kind === "after" ? `after:${preset.minutes}` : `at:${preset.day}:${preset.time}`;

/**
 * The saved options after one native edit, applied to what the environment holds now: the option
 * the user edited is replaced in place, or removed when `next` is null. Null when another client
 * removed or changed that option meanwhile, so the edit never brings back what it took away.
 */
export function applySnoozePresetEdit(
  current: ReadonlyArray<SnoozePresetSetting>,
  edited: SnoozePresetSetting,
  next: SnoozePresetSetting | null,
): ReadonlyArray<SnoozePresetSetting> | null {
  const index = current.findIndex((preset) => snoozePresetKey(preset) === snoozePresetKey(edited));
  if (index === -1) return null;
  return next === null
    ? current.filter((_, at) => at !== index)
    : current.map((preset, at) => (at === index ? next : preset));
}
