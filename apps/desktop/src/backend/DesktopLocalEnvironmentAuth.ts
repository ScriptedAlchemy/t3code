import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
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
/** Nothing tells this app when a server it did not start has stopped. */
const SHARED_HOME_PASS_MS = 1_000;

interface TokenHolder {
  readonly token: string;
  readonly port: number;
  /** The server process and port a passed challenge stands for. */
  readonly server: string;
  readonly passMs: number;
}

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    /** For the server this window uses: this app's own, or the owner of a shared T3 home. */
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(Option.none<string>());
  const mutex = yield* Semaphore.make(1);

  const services = yield* Effect.context<
    FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment | SecureRandom.SecureRandom
  >();
  const passedRef = yield* Ref.make({ server: "", until: 0 });
  const failedRef = yield* Ref.make({ server: "", since: 0, last: 0 });

  const readTokenHolder = Effect.gen(function* () {
    const attached = yield* pool.attachedHomeOwner;
    if (Option.isSome(attached)) {
      const { port, token } = attached.value;
      return { token, port, server: `home:${port}`, passMs: SHARED_HOME_PASS_MS };
    }
    const instances = yield* pool.list;
    const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
    // For a saved token too: while this app's server is down, another app's may answer its port.
    if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
      return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
    }
    const readServer = Effect.gen(function* () {
      const config = yield* primary.currentConfig;
      if (Option.isNone(config)) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const port = Number(config.value.httpBaseUrl.port);
      const pid = Option.getOrUndefined((yield* primary.snapshot).activePid);
      return { config: config.value, port, server: `${pid}:${port}` };
    });
    const cached = yield* Ref.get(tokenRef);
    if (Option.isSome(cached)) {
      const { config, port, server } = yield* readServer;
      // A WSL server's address and environment id are the distro's. It proved its launch secret
      // before it counted as ready.
      if (config.runningDistro !== undefined)
        yield* Ref.set(passedRef, { server, until: Infinity });
      return { token: cached.value, port, server, passMs: Infinity };
    }
    const exchange = Effect.gen(function* () {
      // Each attempt goes only to a backend that is currently ready, at its current port.
      if (!(yield* primary.waitForReady(Duration.infinity))) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const config = yield* primary.currentConfig;
      if (Option.isNone(config)) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const { bootstrap, httpBaseUrl } = config.value;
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
      return yield* bootstrapRemoteBearerSession({
        httpBaseUrl: httpBaseUrl.href,
        credential,
        clientMetadata: {
          label: "T3 Code Desktop",
          deviceType: "desktop",
        },
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    });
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
    yield* Ref.set(tokenRef, Option.some(session.access_token));
    const { port, server } = yield* readServer;
    yield* Ref.set(passedRef, { server, until: Infinity });
    return { token: session.access_token, port, server, passMs: Infinity };
  }) satisfies Effect.Effect<TokenHolder, DesktopLocalEnvironmentAuthError, never>;

  // Every window waits here in turn, so they share one challenge and one pace.
  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        while (true) {
          const { token, port, server, passMs } = yield* readTokenHolder;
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
            continue;
          }

          const signed = yield* DesktopHomeOwner.readEnvironmentId().pipe(
            Effect.flatMap((environmentId) =>
              DesktopHomeOwner.signedToken({ port, token, environmentId }),
            ),
            Effect.orElseSucceed(() => false),
            Effect.provideContext(services),
          );
          const last = yield* Clock.currentTimeMillis;
          if (signed) {
            yield* Ref.set(passedRef, { server, until: last + passMs });
            continue;
          }
          const since = failed?.since ?? last;
          yield* Ref.set(failedRef, { server, since, last });
          if (last - since >= CHALLENGE_GIVE_UP_MS) {
            return yield* new DesktopLocalEnvironmentAuthServerUnprovenError({ port });
          }
        }
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
