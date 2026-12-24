import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** Runs after a transaction's last check, where a slow database would hold its COMMIT. */
export const BeforeCommit = Context.Reference<Effect.Effect<void, SqlError.SqlError>>(
  "t3/plugins/testing/BeforeCommit",
  { defaultValue: () => Effect.void },
);
/** Provide this to the store under test. */
export const pausableSql = Layer.effect(
  SqlClient.SqlClient,
  Effect.map(
    SqlClient.SqlClient,
    (sql) =>
      new Proxy(sql, {
        get: (target, key, receiver) =>
          key === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.flatMap(Effect.serviceOption(target.transactionService), (outer) =>
                  target.withTransaction(
                    Option.isSome(outer)
                      ? effect
                      : Effect.tap(effect, () =>
                          Effect.uninterruptible(Effect.flatten(Effect.service(BeforeCommit))),
                        ),
                  ),
                )
            : Reflect.get(target, key, receiver),
      }),
  ),
);
