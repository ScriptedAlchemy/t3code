import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { DeviceError } from "./device.ts";

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    launchAsset: Schema.Struct({ url: Schema.String }),
    runtimeVersion: Schema.optional(Schema.String),
  }),
);
const Evidence = Schema.fromJsonString(
  Schema.Struct({
    platform: Schema.Literals(["ios", "android"]),
    phase: Schema.Literals(["manifest", "bundle", "ready"]),
    manifestUrl: Schema.String,
    bundleUrl: Schema.optional(Schema.String),
    runtimeVersion: Schema.optional(Schema.String),
    bytes: Schema.optional(Schema.Number),
  }),
);
const decodeManifest = Schema.decodeEffect(Manifest);
const encodeEvidence = Schema.encodeEffect(Evidence);
const isDeviceError = Schema.is(DeviceError);

const requireOk = Effect.fn("developmentBundle.requireOk")(function* (
  response: HttpClientResponse.HttpClientResponse,
  url: string,
) {
  if (response.status === 200) return;
  // An error must not buffer an arbitrarily large body or wait for the rest of it.
  const excerpt = yield* response.stream.pipe(
    Stream.runHead,
    Effect.map((chunk) =>
      Option.isSome(chunk) ? new TextDecoder().decode(chunk.value.subarray(0, 2000)) : "",
    ),
    Effect.orElseSucceed(() => "Unable to read the error response."),
  );
  return yield* new DeviceError({
    message: `Metro returned HTTP ${response.status} for ${url}: ${excerpt}`,
  });
});

/**
 * Expo's iOS client bounds manifest HEAD/GET requests to ten seconds. Warm that endpoint and
 * fully download its advertised launchAsset before opening the client; bundle loading is a
 * separate request. The caller supplies NodeHttpClient.layerNodeHttp so cold compilation is
 * governed by this helper's deadline, not fetch's separate header timeout.
 */
export const prepareDevelopmentBundle = Effect.fn("developmentBundle.prepare")(function* (input: {
  readonly metro: string;
  readonly platform: "ios" | "android";
  readonly out: string;
  readonly manifestFile?: string;
  readonly expectedRuntimeVersion?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const evidencePath = path.join(input.out, "evidence", "development-bundle.json");
  const manifestUrl = input.metro;
  const record = (value: typeof Evidence.Type) =>
    encodeEvidence(value).pipe(Effect.flatMap((json) => fs.writeFileString(evidencePath, json)));

  return yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(evidencePath), { recursive: true });
    yield* record({ platform: input.platform, phase: "manifest", manifestUrl });
    const response = yield* client.get(manifestUrl, {
      headers: {
        accept: "application/expo+json,application/json",
        "expo-platform": input.platform,
        "expo-protocol-version": "0",
      },
    });
    yield* requireOk(response, manifestUrl);
    const body = yield* response.text;
    const manifest = yield* decodeManifest(body).pipe(
      Effect.mapError(
        (cause) =>
          new DeviceError({
            message: `Metro's ${input.platform} manifest at ${manifestUrl} has no valid launchAsset.url: ${String(cause)}. Response: ${body.slice(0, 1000)}`,
          }),
      ),
    );
    const bundleUrl = manifest.launchAsset.url;
    const evidence = {
      platform: input.platform,
      manifestUrl,
      bundleUrl,
      ...(manifest.runtimeVersion === undefined ? {} : { runtimeVersion: manifest.runtimeVersion }),
    };
    yield* record({ ...evidence, phase: "bundle" });
    if (
      input.expectedRuntimeVersion !== undefined &&
      manifest.runtimeVersion !== input.expectedRuntimeVersion
    ) {
      return yield* new DeviceError({
        message: `Metro advertised runtime ${manifest.runtimeVersion ?? "(missing)"}, expected the installed runtime ${input.expectedRuntimeVersion}.`,
      });
    }
    if (URL.parse(bundleUrl)?.origin !== new URL(manifestUrl).origin) {
      return yield* new DeviceError({
        message: `Metro advertised a launch asset outside its owned origin: ${bundleUrl}.`,
      });
    }
    const bundle = yield* client.get(bundleUrl, { headers: { "expo-platform": input.platform } });
    yield* requireOk(bundle, bundleUrl);
    const bytes = yield* bundle.stream.pipe(
      Stream.runFold(
        () => 0,
        (count, chunk) => count + chunk.byteLength,
      ),
    );
    if (bytes === 0)
      return yield* new DeviceError({ message: `Metro returned an empty bundle at ${bundleUrl}.` });
    if (input.manifestFile) yield* fs.writeFileString(input.manifestFile, body);
    yield* record({ ...evidence, phase: "ready", bytes });
    return { manifestUrl, bundleUrl, bytes };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "10 minutes",
      orElse: () =>
        Effect.fail(
          new DeviceError({
            message: `Metro's ${input.platform} development manifest and bundle were not ready within 10 minutes. See ${evidencePath} and ${path.join(input.out, "metro.log")}.`,
          }),
        ),
    }),
    Effect.mapError((cause) =>
      isDeviceError(cause)
        ? cause
        : new DeviceError({
            message: `Preparing Metro's ${input.platform} development bundle failed: ${String(cause)}. See ${evidencePath} and ${path.join(input.out, "metro.log")}.`,
          }),
    ),
  );
});
