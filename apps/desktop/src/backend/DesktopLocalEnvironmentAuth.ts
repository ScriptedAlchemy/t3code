import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const BEARER_REFRESH_SKEW_MS = 60_000;
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthServerUnprovenError extends Schema.TaggedError<DesktopLocalEnvironmentAuthServerUnprovenError>()(
  "DesktopLocalEnvironmentAuthServerUnprovenError",
  { port: Schema.Int },
) {
  override get message(): string {
    return m(
      msg`T3 Code cannot reach its own server on port ${{ port: String(this.port) }}. Another app may be using that port. Restart T3 Code if this does not go away.`,
    );
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthServerUnprovenError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

// The server answers 120 challenges in 10 seconds, for every client together.
const CHALLENGE_INTERVAL_MS = 1_000;
const CHALLENGE_GIVE_UP_MS = 15_000;
/**
 * Nothing tells this app when a server it did not start has stopped, and a challenge for each of a
 * page's requests would pass the server's limit. A token sent to another program within this time
 * is worthless: the home's next server refuses it.
 */
const SHARED_HOME_PASS_MS = 1_000;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    /** For the server this window uses: this app's own, or the owner of a shared T3 home. */
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    /** Drops a token the server refused, so the next `getBearerToken` signs in again. */
    readonly forgetBearerToken: (token: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const mutex = yield* Semaphore.make(1);

  const services = yield* Effect.context<
    FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment | SecureRandom.SecureRandom
  >();
  // Which server process, at which port, passed or failed the last challenge.
  const passedRef = yield* Ref.make({ server: "", until: 0 });
  const failedRef = yield* Ref.make({ server: "", since: 0, last: 0 });

  /** Challenges the owner of a shared home. Undefined when it is worth another look. */
  const readSharedHomeToken = Effect.fn("desktop.localEnvironmentAuth.readSharedHomeToken")(
    function* (session: DesktopHomeOwner.HomeOwnerSession) {
      const { pid, port, token } = session;
      const server = `${pid}:${port}`;
      const passed = yield* Ref.get(passedRef);
      const now = yield* Clock.currentTimeMillis;
      if (passed.server === server && now < passed.until) return token;

      const saved = yield* Ref.get(failedRef);
      const failed =
        saved.server === server && now - saved.last < CHALLENGE_GIVE_UP_MS ? saved : undefined;
      const wait = failed === undefined ? 0 : failed.last + CHALLENGE_INTERVAL_MS - now;
      if (failed !== undefined && wait > 0) {
        if (failed.last - failed.since >= CHALLENGE_GIVE_UP_MS) {
          return yield* new DesktopLocalEnvironmentAuthServerUnprovenError({ port });
        }
        yield* Effect.sleep(wait);
        return undefined;
      }

      if (yield* pool.followHomeOwner) return undefined;
      const signed = yield* DesktopHomeOwner.signedToken(session).pipe(
        Effect.orElseSucceed(() => false),
        Effect.provideContext(services),
      );
      const last = yield* Clock.currentTimeMillis;
      if (signed) {
        yield* Ref.set(passedRef, { server, until: last + SHARED_HOME_PASS_MS });
        return token;
      }
      const since = failed?.since ?? last;
      yield* Ref.set(failedRef, { server, since, last });
      if (last - since >= CHALLENGE_GIVE_UP_MS) {
        return yield* new DesktopLocalEnvironmentAuthServerUnprovenError({ port });
      }
      return undefined;
    },
  );

  // A server refuses the tokens of the one before it, so a token belongs to one process.
  const tokenRef = yield* Ref.make(
    Option.none<{ token: string; server: string; refreshAtMs: number }>(),
  );

  /** Undefined when the server was replaced during the login. */
  const readOwnToken = Effect.gen(function* () {
    const instances = yield* pool.list;
    const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
    // For a saved token too: while this app's server is down, another app's may answer its port.
    const readReadyServer = Effect.gen(function* () {
      if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const config = yield* primary.currentConfig;
      if (Option.isNone(config)) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const { bootstrap, httpBaseUrl } = config.value;
      const pid = Option.getOrUndefined((yield* primary.snapshot).activePid);
      return { bootstrap, httpBaseUrl, server: `${pid}:${httpBaseUrl.port}` };
    });
    const exchange = Effect.gen(function* () {
      // Each attempt goes only to a backend that is currently ready, at its current port.
      const { bootstrap, httpBaseUrl, server } = yield* readReadyServer;
      // Secret-authenticated backends accept the current window token; the launch token may be stale.
      const secret = bootstrap.desktopBootstrapSecret;
      const credential =
        secret === undefined
          ? bootstrap.desktopBootstrapToken
          : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
              Effect.provideService(Mac.Mac, mac),
            );
      if (!credential) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const session = yield* bootstrapRemoteBearerSession({
        httpBaseUrl: httpBaseUrl.href,
        credential,
        clientMetadata: {
          label: "T3 Code Desktop",
          deviceType: "desktop",
        },
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      const refreshAtMs =
        (yield* Clock.currentTimeMillis) + session.expires_in * 1_000 - BEARER_REFRESH_SKEW_MS;
      return { token: session.access_token, server, refreshAtMs };
    });

    const { server } = yield* readReadyServer;
    const cached = yield* Ref.get(tokenRef);
    if (
      Option.isSome(cached) &&
      cached.value.server === server &&
      (yield* Clock.currentTimeMillis) < cached.value.refreshAtMs
    ) {
      return cached.value.token;
    }
    const session = yield* exchange.pipe(
      Effect.retry({
        while: (error) =>
          error._tag !== "DesktopLocalEnvironmentAuthBackendNotConfiguredError" &&
          isTransientBearerBootstrapError(error),
        schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
      }),
      Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
      Effect.mapError((cause) =>
        cause._tag === "DesktopLocalEnvironmentAuthBackendNotConfiguredError"
          ? cause
          : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
      ),
    );
    yield* Ref.set(tokenRef, Option.some(session));
    return (yield* readReadyServer).server === session.server ? session.token : undefined;
  });

  // Every window waits here in turn, so they share one login, one challenge and one pace.
  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        while (true) {
          const attached = yield* pool.attachedHomeOwner;
          const token = yield* Option.isSome(attached)
            ? readSharedHomeToken(attached.value)
            : readOwnToken;
          if (token !== undefined) return token;
        }
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  const forgetBearerToken = (token: string) =>
    Ref.update(
      tokenRef,
      Option.filter((cached) => cached.token !== token),
      // A shared home's token is challenged again too: its server may have been replaced.
    ).pipe(Effect.andThen(Ref.set(passedRef, { server: "", until: 0 })));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken, forgetBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
