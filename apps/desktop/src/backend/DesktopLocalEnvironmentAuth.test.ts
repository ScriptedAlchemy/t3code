// oxlint-disable effecttsgo/node-builtin-import -- Answers challenges from real local servers.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "effect-rstest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { lanDiscoveryProofMessage } from "@t3tools/contracts/lanDiscovery";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@t3tools/shared/desktopBootstrapToken";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const config = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "desktop-bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
};

const layerEnvironment = (environmentId = "") =>
  Layer.merge(
    FileSystem.layerNoop({ readFileString: () => Effect.succeed(environmentId) }),
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      stateDir: "/home",
      path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
  );

describe("DesktopLocalEnvironmentAuth", () => {
  it.effect("exchanges the desktop bootstrap credential once until the session nears expiry", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const waiting = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<boolean>();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.map((count) =>
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    access_token: `desktop-bearer-token-${count}`,
                    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: "orchestration:read",
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            ),
          ),
        ),
      );
      const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
        attachedHomeOwner: Effect.succeedNone,
        list: Effect.succeed([
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: Effect.succeed("Windows"),
            currentConfig: Effect.succeedSome(config),
            snapshot: Effect.succeed({ activePid: Option.some(1) }),
            waitForReady: (timeout: Duration.Duration) =>
              Deferred.succeed(waiting, undefined).pipe(
                Effect.andThen(Deferred.await(ready)),
                Effect.timeout(timeout),
              ),
          },
        ]),
      } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
      const layerTest = DesktopLocalEnvironmentAuth.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerPool, layerHttpClient, NodeCryptoServices.layer, layerEnvironment()),
        ),
      );

      yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const tokens = yield* Effect.all([auth.getBearerToken, auth.getBearerToken], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* TestClock.adjust(Duration.seconds(16));
        assert.strictEqual(yield* Ref.get(requestCount), 0);
        yield* Deferred.succeed(ready, true);
        assert.deepStrictEqual(yield* Fiber.join(tokens), [
          "desktop-bearer-token-1",
          "desktop-bearer-token-1",
        ]);
        assert.strictEqual(yield* Ref.get(requestCount), 1);
        yield* TestClock.adjust(Duration.minutes(58));
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-1");
        assert.strictEqual(yield* Ref.get(requestCount), 1);
        yield* TestClock.adjust(Duration.minutes(1));
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-2");
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-2");
        assert.strictEqual(yield* Ref.get(requestCount), 2);
        yield* auth.forgetBearerToken("desktop-bearer-token-1");
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-2");
        assert.strictEqual(yield* Ref.get(requestCount), 2);
        yield* auth.forgetBearerToken("desktop-bearer-token-2");
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-3");
        assert.strictEqual(yield* auth.getBearerToken, "desktop-bearer-token-3");
        assert.strictEqual(yield* Ref.get(requestCount), 3);
      }).pipe(Effect.provide(layerTest));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "exchanges the current window's token when the backend was launched with a secret",
    () =>
      Effect.gen(function* () {
        const presented = yield* Ref.make<string | null>(null);
        const httpClientLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            return Ref.set(presented, new URLSearchParams(body).get("subject_token")).pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      access_token: "desktop-bearer-token",
                      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                      token_type: "Bearer",
                      expires_in: 3600,
                      scope: "orchestration:read",
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                ),
              ),
            );
          }),
        );
        const poolLayer = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
          attachedHomeOwner: Effect.succeedNone,
          list: Effect.succeed([
            {
              id: PRIMARY_LOCAL_ENVIRONMENT_ID,
              label: Effect.succeed("Windows"),
              snapshot: Effect.succeed({ activePid: Option.some(1) }),
              waitForReady: () => Effect.succeed(true),
              currentConfig: Effect.succeedSome({
                ...config,
                bootstrap: { ...config.bootstrap, desktopBootstrapSecret: "desktop-secret" },
              }),
            },
          ]),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);

        yield* TestClock.setTime(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2 + 1);
        yield* Effect.gen(function* () {
          const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
          return yield* auth.getBearerToken;
        }).pipe(
          Effect.provide(
            DesktopLocalEnvironmentAuth.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  poolLayer,
                  httpClientLayer,
                  NodeCryptoServices.layer,
                  layerEnvironment(),
                ),
              ),
            ),
          ),
        );

        assert.strictEqual(
          yield* Ref.get(presented),
          yield* currentDesktopBootstrapToken(
            "desktop-secret",
            DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2 + 1,
          ).pipe(Effect.provide(NodeCryptoServices.layer)),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  const tokenResponse = (
    request: HttpClientRequest.HttpClientRequest,
    accessToken = "desktop-bearer-token",
  ) =>
    HttpClientResponse.fromWeb(
      request,
      new Response(
        JSON.stringify({
          access_token: accessToken,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "orchestration:read",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
    attachedHomeOwner: Effect.succeedNone,
    list: Effect.succeed([
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: Effect.succeed("Windows"),
        currentConfig: Effect.succeedSome(config),
        snapshot: Effect.succeed({ activePid: Option.some(1) }),
        waitForReady: () => Effect.succeed(true),
      },
    ]),
  } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
  const makeExchange = (failures: number, failure: () => Response) =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.map((count) =>
              count <= failures
                ? HttpClientResponse.fromWeb(request, failure())
                : tokenResponse(request),
            ),
          ),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerPool,
                layerHttpClient,
                NodeCryptoServices.layer,
                layerEnvironment(),
              ),
            ),
          ),
        ),
      );
      return { auth, requestCount };
    });

  it.effect("does not retry the exchange while the backend is not ready", () =>
    Effect.gen(function* () {
      const stopped = yield* Ref.make(false);
      const readyAgain = yield* Deferred.make<void>();
      const requestCount = yield* Ref.make(0);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.tap(() => Ref.set(stopped, true)),
            Effect.map((count) =>
              count === 1
                ? HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))
                : tokenResponse(request),
            ),
          ),
        ),
      );
      const layerRestartingPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
        attachedHomeOwner: Effect.succeedNone,
        list: Effect.succeed([
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: Effect.succeed("Windows"),
            currentConfig: Effect.succeedSome(config),
            snapshot: Effect.succeed({ activePid: Option.some(1) }),
            waitForReady: () =>
              Ref.get(stopped).pipe(
                Effect.flatMap((isStopped) =>
                  isStopped ? Deferred.await(readyAgain) : Effect.void,
                ),
                Effect.as(true),
              ),
          },
        ]),
      } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerRestartingPool,
                layerHttpClient,
                NodeCryptoServices.layer,
                layerEnvironment(),
              ),
            ),
          ),
        ),
      );

      const fiber = yield* Effect.forkChild(auth.getBearerToken);
      yield* TestClock.adjust(Duration.seconds(5));
      assert.strictEqual(yield* Ref.get(requestCount), 1);

      yield* Ref.set(stopped, false);
      yield* Deferred.succeed(readyAgain, undefined);
      assert.strictEqual(yield* Fiber.join(fiber), "desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a saved token back while its own server is down", () =>
    Effect.gen(function* () {
      const ready = yield* SubscriptionRef.make(true);
      const port = yield* Ref.make(3773);
      const exchangedWith: string[] = [];
      const layerMovingPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
        attachedHomeOwner: Effect.succeedNone,
        list: Effect.succeed([
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: Effect.succeed("Windows"),
            currentConfig: Ref.get(port).pipe(
              Effect.map((current) =>
                Option.some({ ...config, httpBaseUrl: new URL(`http://127.0.0.1:${current}`) }),
              ),
            ),
            snapshot: Effect.succeed({ activePid: Option.some(1) }),
            waitForReady: () =>
              SubscriptionRef.changes(ready).pipe(
                Stream.filter((value) => value),
                Stream.runHead,
                Effect.as(true),
              ),
          },
        ]),
      } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            exchangedWith.push(new URL(request.url).port);
            if (exchangedWith.length > 1) return tokenResponse(request);
            // The server dies during the exchange and comes back on another port.
            yield* SubscriptionRef.set(ready, false);
            yield* Ref.set(port, 3774);
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
          }),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerMovingPool,
                layerHttpClient,
                NodeCryptoServices.layer,
                layerEnvironment(),
              ),
            ),
          ),
        ),
      );
      const first = yield* Effect.forkChild(auth.getBearerToken);
      yield* TestClock.adjust(Duration.seconds(2));
      assert.deepStrictEqual(exchangedWith, ["3773"]);
      yield* SubscriptionRef.set(ready, true);
      assert.strictEqual(yield* Fiber.join(first), "desktop-bearer-token");
      assert.deepStrictEqual(exchangedWith, ["3773", "3774"]);

      yield* SubscriptionRef.set(ready, false);
      const during = yield* Effect.forkChild(auth.getBearerToken);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.isUndefined(during.pollUnsafe());
      yield* SubscriptionRef.set(ready, true);
      assert.strictEqual(yield* Fiber.join(during), "desktop-bearer-token");
      assert.strictEqual(exchangedWith.length, 2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  describe("hands out a token only for the current server", () => {
    const environmentId = "bde15824-93d9-4339-a70a-599fcbe36b27";
    const key = Buffer.alloc(32, 1);
    const token = `YQ.${key.toString("base64url")}`;
    type Challenge = { readonly payload: string; readonly nonce: string };
    const startServer = Effect.gen(function* () {
      const challenges: Challenge[] = [];
      const server = NodeHttp.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const challenge = JSON.parse(Buffer.concat(chunks).toString()) as Challenge;
        challenges.push(challenge);
        const { port } = server.address() as NodeNet.AddressInfo;
        const proof = NodeCrypto.createHmac("sha256", key)
          .update(lanDiscoveryProofMessage(challenge.nonce, environmentId, "127.0.0.1", port))
          .digest("base64url");
        response.end(JSON.stringify({ proof }));
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        ),
        () =>
          Effect.sync(() => {
            server.close();
            server.closeAllConnections();
          }),
      );
      return { challenges, port: (server.address() as NodeNet.AddressInfo).port };
    });

    /** `home` is a T3 home another app's server owns; otherwise this app runs its own server. */
    const makeAuth = (input: { readonly home: boolean; readonly port: () => number }) =>
      Effect.gen(function* () {
        let pid = 1;
        let logins = 0;
        let looks = 0;
        let onLogin = () => {};
        const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
          attachedHomeOwner: Effect.sync(() =>
            input.home
              ? Option.some({ pid, port: input.port(), token, environmentId })
              : Option.none(),
          ),
          followHomeOwner: Effect.sync(() => {
            looks += 1;
            return false;
          }),
          list: Effect.succeed([
            {
              id: PRIMARY_LOCAL_ENVIRONMENT_ID,
              label: Effect.succeed("Local"),
              waitForReady: () => Effect.succeed(true),
              snapshot: Effect.sync(() => ({ activePid: Option.some(pid) })),
              currentConfig: Effect.sync(() =>
                Option.some({
                  ...config,
                  httpBaseUrl: new URL(`http://127.0.0.1:${input.port()}`),
                }),
              ),
            },
          ]),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
        const layerLogin = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              logins += 1;
              onLogin();
              return tokenResponse(request, `${logins}.${key.toString("base64url")}`);
            }),
          ),
        );
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
          Effect.provide(
            DesktopLocalEnvironmentAuth.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  layerPool,
                  layerLogin,
                  NodeCryptoServices.layer,
                  layerEnvironment(environmentId),
                ),
              ),
            ),
          ),
        );
        const restart = () => {
          pid += 1;
        };
        return {
          auth,
          looks: () => looks,
          restart,
          onNextLogin: (run: () => void) => {
            onLogin = () => {
              onLogin = () => {};
              run();
            };
          },
        };
      });

    it.effect("logs in once per process of its own server", () =>
      Effect.gen(function* () {
        const { auth, restart, onNextLogin } = yield* makeAuth({ home: false, port: () => 3773 });
        const signature = key.toString("base64url");
        const ask = Effect.all(Array.from({ length: 200 }, () => auth.getBearerToken));
        assert.deepStrictEqual([...new Set(yield* ask)], [`1.${signature}`]);
        restart();
        assert.deepStrictEqual([...new Set(yield* ask)], [`2.${signature}`]);
        restart();
        // Dies while it answers the login, so its token is already refused.
        onNextLogin(restart);
        assert.deepStrictEqual([...new Set(yield* ask)], [`4.${signature}`]);
      }),
    );

    it.effect("challenges a shared home's server again after a second, or at another port", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* startServer;
          const second = yield* startServer;
          let port = first.port;
          const { auth } = yield* makeAuth({ home: true, port: () => port });
          yield* Effect.all([auth.getBearerToken, auth.getBearerToken]);
          assert.strictEqual(first.challenges.length, 1);
          port = second.port;
          yield* auth.getBearerToken;
          assert.strictEqual(second.challenges.length, 1);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* auth.getBearerToken;
          assert.strictEqual(second.challenges.length, 2);
          assert.notStrictEqual(second.challenges[0]?.nonce, second.challenges[1]?.nonce);
        }),
      ),
    );

    it.effect(
      "gives up on a shared home after 15 seconds, at one try a second for all windows",
      () =>
        Effect.gen(function* () {
          // Nothing listens there.
          const { auth, looks } = yield* makeAuth({ home: true, port: () => 1 });
          const windows = yield* Effect.all(
            Array.from({ length: 5 }, () => Effect.flip(auth.getBearerToken)),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* TestClock.adjust(Duration.seconds(14));
          assert.isUndefined(windows.pollUnsafe());
          yield* TestClock.adjust(Duration.seconds(1));
          for (const error of yield* Fiber.join(windows)) assert.include(error.message, "port 1");
          assert.strictEqual(looks(), 16);
          // Later requests hear it at once, and keep the pace.
          yield* Effect.flip(auth.getBearerToken);
          assert.strictEqual(looks(), 16);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Effect.all([Effect.flip(auth.getBearerToken), Effect.flip(auth.getBearerToken)]);
          assert.strictEqual(looks(), 17);
        }),
    );
  });

  it.effect("does not retry a rejected bootstrap credential", () =>
    Effect.gen(function* () {
      const { auth, requestCount } = yield* makeExchange(1, () =>
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-1",
          },
          { status: 401 },
        ),
      );

      const fiber = yield* auth.getBearerToken.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(fiber);

      assert.strictEqual(error._tag, "DesktopLocalEnvironmentAuthSessionBootstrapError");
      assert.strictEqual(yield* Ref.get(requestCount), 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits through a backend that stalls for 30 seconds after it is ready", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            yield* Ref.update(requestCount, (count) => count + 1);
            const now = yield* Clock.currentTimeMillis;
            return now < 30_000 ? yield* Effect.never : tokenResponse(request);
          }),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(
          DesktopLocalEnvironmentAuth.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerPool,
                layerHttpClient,
                NodeCryptoServices.layer,
                layerEnvironment(),
              ),
            ),
          ),
        ),
      );

      const fiber = yield* auth.getBearerToken.pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(45));
      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isSuccess(result));
      assert.strictEqual(yield* Ref.get(requestCount), 4);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
