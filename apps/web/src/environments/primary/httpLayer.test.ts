import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopBridge } from "@t3tools/contracts/ipc";
import { afterEach, describe, expect, it, rs } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import { fetchSessionState } from "./auth";
import * as PrimaryEnvironmentHttpClient from "./httpClient";
import * as PrimaryEnvironmentHttpLayer from "./httpLayer";

function createSignal<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe.sequential("primary environment HTTP layer", () => {
  afterEach(() => {
    rs.useRealTimers();
    Reflect.deleteProperty(globalThis, "window");
    rs.unstubAllGlobals();
  });

  it.effect("uses cookie credentials for browser primary environments", () => {
    const fetchMock = rs.fn().mockResolvedValue(new Response(null, { status: 200 }));
    rs.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://127.0.0.1:3773/settings",
          origin: "http://127.0.0.1:3773",
        },
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).toBe("include");
      expect(request.headers.get("authorization")).toBeNull();
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  const stubDesktopWindow = (bridge: {
    readonly port: () => number;
    readonly token: () => Promise<string>;
  }) =>
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app", href: "t3code://app/" },
        desktopBridge: {
          getLocalEnvironmentEnabled: () => true,
          getLocalEnvironmentBootstraps: () => [
            {
              id: PRIMARY_LOCAL_ENVIRONMENT_ID,
              label: "Local environment",
              runningDistro: null,
              httpBaseUrl: `http://127.0.0.1:${bridge.port()}/`,
              wsBaseUrl: `ws://127.0.0.1:${bridge.port()}/`,
            },
          ],
          getLocalEnvironmentBearerToken: bridge.token,
        } as unknown as DesktopBridge,
      },
    });

  it.effect("uses bearer auth without cookies for desktop-managed primaries", () => {
    const requested = createSignal<void>();
    const bearerToken = createSignal<string>();
    const fetchMock = rs.fn().mockResolvedValue(new Response(null, { status: 200 }));
    rs.stubGlobal("fetch", fetchMock);
    stubDesktopWindow({
      port: () => 3773,
      token: () => {
        requested.resolve(undefined);
        return bearerToken.promise;
      },
    });

    return Effect.gen(function* () {
      const requestFiber = yield* HttpClient.get(
        "http://127.0.0.1:3773/api/connect/link-state",
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => requested.promise);
      expect(fetchMock).not.toHaveBeenCalled();
      bearerToken.resolve("desktop-bearer-token");
      yield* Fiber.join(requestFiber);

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).not.toBe("include");
      expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("sends nothing to the old port of a server that is down or has moved", () => {
    const recovered = createSignal<string>();
    const asked = createSignal<void>();
    let port = 3773;
    let token = () => Promise.resolve("desktop-bearer-token");
    const fetchMock = rs.fn().mockImplementation(async () => new Response(null, { status: 200 }));
    rs.stubGlobal("fetch", fetchMock);
    stubDesktopWindow({ port: () => port, token: () => token() });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Its server dies; another app's server may answer on 3773 now.
      token = () => {
        asked.resolve(undefined);
        return recovered.promise;
      };
      const waiting = yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session?a=1").pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => asked.promise);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      port = 3774;
      recovered.resolve("desktop-bearer-token");
      yield* Fiber.join(waiting);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "http://127.0.0.1:3774/api/auth/session?a=1",
      );
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("sends the typed client's relative paths to the current port, with the token", () => {
    let port = 3773;
    const fetchMock = rs.fn().mockImplementation(async () => Response.json({}));
    rs.stubGlobal("fetch", fetchMock);
    stubDesktopWindow({ port: () => port, token: async () => "desktop-bearer-token" });

    return Effect.gen(function* () {
      const client = yield* PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient;
      const readSession = client.auth.session({ headers: {} }).pipe(Effect.ignore);
      yield* readSession;
      port = 3774;
      yield* readSession;
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        "http://127.0.0.1:3773/api/auth/session",
        "http://127.0.0.1:3774/api/auth/session",
      ]);
      const sent = new Request(fetchMock.mock.calls[1]?.[0], fetchMock.mock.calls[1]?.[1]);
      expect(sent.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(
      Effect.provide(
        PrimaryEnvironmentHttpClient.layer.pipe(
          Layer.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()),
        ),
      ),
    );
  });

  it("shows the desktop app's own explanation when it withholds the token", async () => {
    const text = "T3 Code cannot reach its own server on port 3773.";
    rs.stubGlobal("fetch", rs.fn());
    stubDesktopWindow({
      port: () => 3773,
      token: () =>
        Promise.reject(
          new Error(
            `Error invoking remote method 'desktop:get-local-environment-bearer-token': DesktopLocalEnvironmentAuthServerUnprovenError: ${text}`,
          ),
        ),
    });
    rs.useFakeTimers();

    const failure = fetchSessionState().catch((cause: unknown) => cause);
    // The page retries for 15 seconds before it reports.
    await rs.advanceTimersByTimeAsync(16_000);
    const error = await failure;

    expect(errorDisplayMessage(error)).toBe(text);
  });
});
