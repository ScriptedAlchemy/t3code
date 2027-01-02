import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  countRefusal,
  flushRefusals,
  REFUSAL_WINDOW_MS,
  type RefusalCounts,
  type RefusalLine,
} from "./connectionLogRules.ts";

// About 4,000 lines in all: days of connections, where the trace beside it keeps 20 minutes.
const LOG_MAX_BYTES = 256 * 1024;
const LOG_MAX_FILES = 4;
const USER_AGENT_MAX_LENGTH = 160;

/** What the server knows of a client when it asks to connect. */
export interface ConnectionClient {
  /** The client's own name for itself, such as `web`, `desktop` or `mobile`. */
  readonly surface?: string | undefined;
  readonly userAgent?: string | undefined;
  /** How it reached the server, when the client says. */
  readonly connectionMethod?: string | undefined;
}

export interface ConnectionLogService {
  /** Records a connection from when it opens until `served` ends, with how long and why. */
  readonly during: <A, E, R>(
    client: ConnectionClient,
    /** Why a connection that ended without an error ended, when the caller knows. */
    ended: () => string | undefined,
    served: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Records an upgrade the server refused. Repeats are written once a minute with their count. */
  readonly refused: (
    client: ConnectionClient,
    status: number,
    reason: string,
  ) => Effect.Effect<void>;
}

/** A server without the log, as in tests, serves connections and records nothing. */
const silent: ConnectionLogService = {
  during: (_client, _ended, served) => served,
  refused: () => Effect.void,
};

export class ConnectionLog extends Context.Reference<ConnectionLogService>(
  "t3/observability/ConnectionLog",
  { defaultValue: () => silent },
) {}

const encodeLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const describe = (client: ConnectionClient) => ({
  client: client.surface ?? "unknown",
  ...(client.connectionMethod === undefined ? {} : { via: client.connectionMethod }),
  ...(client.userAgent === undefined
    ? {}
    : { userAgent: client.userAgent.slice(0, USER_AGENT_MAX_LENGTH) }),
});

/** Why a connection ended, from how serving it ended. */
export function connectionEndReason(
  exit: Exit.Exit<unknown, unknown>,
  ended: string | undefined,
): string {
  if (Exit.isSuccess(exit)) return ended ?? "socket-closed";
  // The server stopping, or the transport cutting the request, interrupts the connection.
  if (Cause.hasInterruptsOnly(exit.cause)) return ended ?? "interrupted";
  const error = Cause.squash(exit.cause);
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "error";
  return `failed:${tag}`;
}

export interface ConnectionLogOptions {
  readonly filePath: string;
  readonly maxBytes?: number;
}

export const layerWith = (options: ConnectionLogOptions) =>
  Layer.effect(
    ConnectionLog,
    Effect.gen(function* () {
      const sink = yield* makeAsyncRotatingFileSink({
        filePath: options.filePath,
        maxBytes: options.maxBytes ?? LOG_MAX_BYTES,
        maxFiles: LOG_MAX_FILES,
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("connection log unavailable", { filePath: options.filePath }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      if (sink === undefined) return silent;
      const write = (event: string, fields: object) =>
        DateTime.now.pipe(
          Effect.flatMap((now) => encodeLine({ time: DateTime.formatIso(now), event, ...fields })),
          Effect.flatMap((line) => sink.write(`${line}\n`)),
          // The record must never cost a client its connection.
          Effect.ignore,
        );
      const nextId = yield* Ref.make(0);
      const refusals = yield* Ref.make<RefusalCounts>(new Map());
      /** What each kind of refusal is written with, by its key. */
      const kinds = new Map<string, object>();
      const writeRefusals = (lines: ReadonlyArray<RefusalLine>) =>
        Effect.forEach(lines, ({ key, count }) => write("refused", { ...kinds.get(key), count }), {
          discard: true,
        });
      const flush = (all: boolean) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            Ref.modify(refusals, (counts) => {
              const flushed = flushRefusals(counts, now, all);
              return [flushed.lines, flushed.counts] as const;
            }),
          ),
          Effect.tap(writeRefusals),
          Effect.tap(() =>
            Ref.get(refusals).pipe(
              Effect.map((counts) => {
                for (const key of kinds.keys()) if (!counts.has(key)) kinds.delete(key);
              }),
            ),
          ),
        );
      yield* flush(false).pipe(
        Effect.repeat(Schedule.spaced(`${REFUSAL_WINDOW_MS} millis`)),
        Effect.forkScoped,
      );
      yield* Effect.addFinalizer(() => flush(true));

      return ConnectionLog.of({
        // Untraced: it wraps a connection for its whole life, inside the request's own span.
        during: Effect.fnUntraced(function* <A, E, R>(
          client: ConnectionClient,
          ended: () => string | undefined,
          served: Effect.Effect<A, E, R>,
        ) {
          return yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const id = yield* Ref.updateAndGet(nextId, (value) => value + 1);
              const openedAt = yield* Clock.currentTimeMillis;
              yield* write("opened", { id, ...describe(client) });
              return { id, openedAt };
            }),
            () => served,
            ({ id, openedAt }, exit) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  write("closed", {
                    id,
                    ...describe(client),
                    durationMs: now - openedAt,
                    reason: connectionEndReason(exit, ended()),
                  }),
                ),
              ),
          );
        }),
        refused: Effect.fn("ConnectionLog.refused")(function* (
          client: ConnectionClient,
          status: number,
          reason: string,
        ) {
          const fields = { status, reason, ...describe(client) };
          const key = [status, reason, fields.client, client.userAgent ?? ""].join("\u0000");
          kinds.set(key, fields);
          const now = yield* Clock.currentTimeMillis;
          const line = yield* Ref.modify(refusals, (counts) => {
            const counted = countRefusal(counts, key, now);
            return [counted.line, counted.counts] as const;
          });
          if (line !== null) yield* writeRefusals([line]);
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith({
      filePath: path.join(path.dirname(serverTracePath), "connections.ndjson"),
    });
  }),
);
