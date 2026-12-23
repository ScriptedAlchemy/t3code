import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** When the current local day began, which is what a plugin's daily call limit counts from. */
export const startOfToday = DateTime.now.pipe(
  Effect.map((now) =>
    DateTime.formatIso(DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day")),
  ),
);
