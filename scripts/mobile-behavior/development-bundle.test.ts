import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { prepareDevelopmentBundle } from "./development-bundle.ts";

const metro = "http://127.0.0.1:52763";
const assetUrl = (platform: "ios" | "android") =>
  `${metro}/apps/mobile/index.ts.bundle?platform=${platform}&dev=true&transform.engine=hermes&selection=a%2Fb`;
const manifest = (platform: "ios" | "android") => ({
  body: JSON.stringify({
    launchAsset: { url: assetUrl(platform) },
    runtimeVersion: "2.4.0",
    extra: { scope: "development" },
  }),
});
const fixture = Effect.fn("developmentBundle.fixture")(function* (
  responses: ReadonlyArray<{
    readonly status?: number;
    readonly body?: string;
    readonly stream?: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>;
  }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const out = yield* fs.makeTempDirectoryScoped({ prefix: "t3-development-bundle-" });
  const requests: Array<{
    url: string;
    platform: string | undefined;
    accept: string | undefined;
    signal: AbortSignal;
  }> = [];
  const client = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url, signal) => {
      const answer = responses[requests.length];
      requests.push({
        url: url.href,
        platform: request.headers["expo-platform"],
        accept: request.headers.accept,
        signal,
      });
      if (!answer) return Effect.die(`Unexpected request: ${url.href}`);
      const response = HttpClientResponse.fromWeb(
        request,
        new Response(answer.body ?? null, { status: answer.status ?? 200 }),
      );
      if (answer.stream) Object.defineProperty(response, "stream", { value: answer.stream });
      return Effect.succeed(response);
    }),
  );
  const manifestFile = path.join(out, "expo-manifest.json");
  return {
    out,
    requests,
    manifestFile,
    run: (platform: "ios" | "android", expectedRuntimeVersion = "2.4.0") =>
      prepareDevelopmentBundle({ metro, platform, out, manifestFile, expectedRuntimeVersion }).pipe(
        Effect.provide(client),
      ),
    evidence: fs
      .readFileString(path.join(out, "evidence", "development-bundle.json"))
      .pipe(Effect.map((json) => JSON.parse(json))),
  };
});

it.layer(NodeServices.layer)("development bundle readiness", (it) => {
  it.effect.each(["ios", "android"] as const)(
    "waits for the complete %s launch asset, preserving the manifest's URL and platform",
    (platform) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const first = new TextEncoder().encode("first chunk");
        const last = new TextEncoder().encode("last chunk");
        const stream = Stream.concat(
          Stream.succeed(first).pipe(Stream.tap(() => Deferred.succeed(started, undefined))),
          Stream.fromEffect(Deferred.await(finish)).pipe(Stream.map(() => last)),
        );
        const state = yield* fixture([manifest(platform), { stream }]);
        const waiting = yield* state
          .run(platform)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const milestone = yield* Effect.race(
          Fiber.join(waiting).pipe(Effect.as("completed")),
          Deferred.await(started).pipe(Effect.as("body started")),
        );
        expect(milestone).toBe("body started");
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(state.manifestFile)).toBe(false);
        expect(yield* state.evidence).toMatchObject({
          phase: "bundle",
          bundleUrl: assetUrl(platform),
        });
        expect(
          state.requests.map(({ url, platform: selected }) => ({ url, platform: selected })),
        ).toEqual([
          { url: `${metro}/`, platform },
          { url: assetUrl(platform), platform },
        ]);
        expect(state.requests[0]?.accept).toBe("application/expo+json,application/json");
        yield* Deferred.succeed(finish, undefined);
        expect(yield* Fiber.join(waiting)).toEqual({
          manifestUrl: metro,
          bundleUrl: assetUrl(platform),
          bytes: first.byteLength + last.byteLength,
        });
        expect(yield* state.evidence).toMatchObject({
          phase: "ready",
          platform,
          runtimeVersion: "2.4.0",
          bytes: first.byteLength + last.byteLength,
        });
        expect(yield* fs.readFileString(state.manifestFile)).toBe(manifest(platform).body);
        expect(state.requests.every(({ signal }) => signal.aborted)).toBe(true);
      }),
  );

  it.effect("does not choose a guessed entry when the Expo manifest has no launch asset", () =>
    Effect.gen(function* () {
      const state = yield* fixture([{ body: '{"bundleUrl":"/guessed.bundle"}' }]);
      const error = yield* state.run("ios").pipe(Effect.flip);
      expect(error.message).toContain("has no valid launchAsset.url");
      expect(error.message).toContain("guessed.bundle");
      expect(state.requests).toHaveLength(1);
      expect(yield* state.evidence).toMatchObject({ phase: "manifest" });
    }),
  );

  it.effect("refuses to warm a manifest for a different installed runtime", () =>
    Effect.gen(function* () {
      const state = yield* fixture([manifest("ios")]);
      const error = yield* state.run("ios", "different-runtime").pipe(Effect.flip);
      expect(error.message).toContain("expected the installed runtime different-runtime");
      expect(state.requests).toHaveLength(1);
      expect(yield* state.evidence).toMatchObject({ phase: "bundle", runtimeVersion: "2.4.0" });
    }),
  );

  it.effect.each(["manifest", "bundle"] as const)(
    "reports the %s HTTP error and retains an unfinished receipt",
    (phase) =>
      Effect.gen(function* () {
        const failure = { status: 503, body: "TransformError: unable to resolve selected remote" };
        const state = yield* fixture(phase === "manifest" ? [failure] : [manifest("ios"), failure]);
        const error = yield* state.run("ios").pipe(Effect.flip);
        expect(error.message).toContain("HTTP 503");
        expect(error.message).toContain("TransformError: unable to resolve selected remote");
        expect(error.message).toContain(phase === "manifest" ? metro : assetUrl("ios"));
        expect(yield* state.evidence).toMatchObject({ phase });
        expect(state.requests).toHaveLength(phase === "manifest" ? 1 : 2);
      }),
  );

  it.effect("rejects an empty successful response instead of declaring the bundle ready", () =>
    Effect.gen(function* () {
      const state = yield* fixture([manifest("android"), { body: "" }]);
      const error = yield* state.run("android").pipe(Effect.flip);
      expect(error.message).toContain("empty bundle");
      expect(yield* state.evidence).toMatchObject({ phase: "bundle" });
    }),
  );

  it.effect("cancels an unfinished body at the total compilation deadline", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const stream = Stream.fromEffect(
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
      const state = yield* fixture([manifest("ios"), { stream }]);
      const waiting = yield* state
        .run("ios")
        .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* TestClock.adjust("10 minutes");
      const error = yield* Fiber.join(waiting);
      expect(error.message).toContain("not ready within 10 minutes");
      yield* Deferred.await(closed);
      expect(state.requests.every(({ signal }) => signal.aborted)).toBe(true);
      expect(yield* state.evidence).toMatchObject({ phase: "bundle" });
    }),
  );
});
