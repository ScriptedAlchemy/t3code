import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESET_MINUTES,
  SnoozePresetDay,
  type SnoozePresetSetting,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { type Msg, msg, plural } from "gt-i18n";

import { snoozePresetId } from "./state/threadSettled.ts";

export const UNIT_MINUTES = { minutes: 1, hours: 60, days: 24 * 60 } as const;
export type DurationUnit = keyof typeof UNIT_MINUTES;

export const UNIT_LABELS: Record<DurationUnit, (values: { count: number }) => string | Msg> = {
  minutes: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "minute", other: "minutes" })}`,
  hours: ({ count }: { count: number }) =>
    msg`${plural({ count }, { one: "hour", other: "hours" })}`,
  days: ({ count }: { count: number }) =>
    msg({
      context: "after In, as in: In 2 days",
    })`${plural({ count }, { one: "day", other: "days" })}`,
};

const WHEN_LABELS: Record<"after" | "today" | "tomorrow", string | Msg> = {
  after: msg({ context: "snooze for a duration, as in: In 2 hours" })`In`,
  today: msg("Today"),
  tomorrow: msg("Tomorrow"),
};

// Midnight UTC on 2024-01-01, a Monday, through Sunday 2024-01-07.
const WEEKDAY_EPOCH_MS: Record<Exclude<SnoozePresetDay, "today" | "tomorrow">, number> = {
  monday: 1_704_067_200_000,
  tuesday: 1_704_153_600_000,
  wednesday: 1_704_240_000_000,
  thursday: 1_704_326_400_000,
  friday: 1_704_412_800_000,
  saturday: 1_704_499_200_000,
  sunday: 1_704_585_600_000,
};

export function whenLabel(
  value: "after" | SnoozePresetDay,
  resolve: (message: string | Msg) => string,
  locale: string,
): string {
  if (value === "after" || value === "today" || value === "tomorrow") {
    return resolve(WHEN_LABELS[value]);
  }
  const name = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    WEEKDAY_EPOCH_MS[value],
  );
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}

export const WHEN_VALUES = ["after", ...SnoozePresetDay.literals] as const;

// Offered in order when adding, skipping any already in the list.
const ADD_CANDIDATES: ReadonlyArray<SnoozePresetSetting> = [
  ...DEFAULT_SNOOZE_PRESETS,
  { kind: "after", minutes: 30 },
  { kind: "at", day: "saturday", time: "09:00" },
  { kind: "after", minutes: 24 * 60 },
];

export function splitMinutes(minutes: number): { amount: number; unit: DurationUnit } {
  if (minutes % UNIT_MINUTES.days === 0)
    return { amount: minutes / UNIT_MINUTES.days, unit: "days" };
  if (minutes % UNIT_MINUTES.hours === 0) {
    return { amount: minutes / UNIT_MINUTES.hours, unit: "hours" };
  }
  return { amount: minutes, unit: "minutes" };
}

export const maxAmount = (unit: DurationUnit) =>
  Math.floor(MAX_SNOOZE_PRESET_MINUTES / UNIT_MINUTES[unit]);

export function nextCandidate(presets: ReadonlyArray<SnoozePresetSetting>): SnoozePresetSetting {
  const used = new Set(presets.map(snoozePresetId));
  return (
    ADD_CANDIDATES.find((candidate) => !used.has(snoozePresetId(candidate))) ?? {
      kind: "after",
      minutes: 60,
    }
  );
}

// Row order is only display order, so it does not make a list differ from the defaults.
export function sameSnoozePresets(
  left: ReadonlyArray<SnoozePresetSetting>,
  right: ReadonlyArray<SnoozePresetSetting>,
) {
  const ids = (presets: ReadonlyArray<SnoozePresetSetting>) => presets.map(snoozePresetId).sort();
  return Equal.equals(ids(left), ids(right));
}

const isSnoozePresetDay = Schema.is(SnoozePresetDay);

export interface KindMemory {
  readonly minutes: number;
  readonly time: string;
}

export function withWhen(
  preset: SnoozePresetSetting,
  when: string,
  memory: KindMemory,
): SnoozePresetSetting | null {
  if (when === "after") {
    return preset.kind === "after" ? preset : { kind: "after", minutes: memory.minutes };
  }
  if (!isSnoozePresetDay(when)) return null;
  return { kind: "at", day: when, time: preset.kind === "at" ? preset.time : memory.time };
}

/** Times of day a native picker offers: every half hour, and the preset's own if it is between. */
export function snoozeTimeChoices(current: string): ReadonlyArray<string> {
  const times = Array.from({ length: 48 }, (_, index) => {
    const hours = String(Math.floor(index / 2)).padStart(2, "0");
    return `${hours}:${index % 2 === 0 ? "00" : "30"}`;
  });
  return times.includes(current) ? times : [...times, current].sort();
}

/** Amounts a native picker offers for a unit, with the preset's own amount if it is between. */
export function snoozeAmountChoices(unit: DurationUnit, current: number): ReadonlyArray<number> {
  const base = {
    minutes: [5, 10, 15, 20, 30, 45],
    hours: [1, 2, 3, 4, 6, 8, 12],
    days: [1, 2, 3, 7],
  }[unit].filter((amount) => amount <= maxAmount(unit));
  return base.includes(current) ? base : [...base, current].sort((a, b) => a - b);
}

export const SNOOZE_COPY = {
  title: msg("Snooze"),
  description: msg(
    "Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.",
  ),
  passed: msg("Passed for today"),
  duplicate: msg("Duplicate of an option above"),
  sameTime: msg("Same time as an option above"),
  customOnly: msg("Menus offer only Custom…"),
  add: msg("Add option"),
  reset: msg("Reset snooze options to default"),
  when: msg("When"),
  amount: msg("Amount"),
  unit: msg({ context: "unit of time" })`Unit`,
  time: msg({ context: "time of day" })`Time`,
  remove: msg("Remove"),
  done: msg("Done"),
  changedElsewhere: msg(
    "This option changed on another device. The list now shows what is saved there.",
  ),
} as const;

export const snoozeMenuNow = (options: string) => msg`Menu now: ${{ options }}`;
export const snoozeUpTo = (count: number) => msg`Up to ${{ count }} options`;
