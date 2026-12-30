import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** When the current local day began, which is what a plugin's daily call limit counts from. */
export const localDayStart = (now: DateTime.DateTime) =>
  DateTime.formatIso(DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day"));

export const startOfToday = DateTime.now.pipe(Effect.map(localDayStart));

/** A finished row with an unknown outcome is a call T3 refused before sending. Older builds decode
 * it and count it, which only spends less. A crash leaves `finished_at` empty and still counts. */
export const mayHaveBeenSent = (sql: SqlClient.SqlClient) =>
  sql`NOT (outcome = 'unknown' AND finished_at IS NOT NULL)`;
