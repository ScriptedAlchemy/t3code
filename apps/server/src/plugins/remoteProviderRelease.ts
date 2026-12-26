import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import {
  resolveRemoteProviderRelease,
  validateRemoteProviderUrl,
} from "@t3tools/plugin-api/release";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const DESCRIPTOR_TIMEOUT = "10 seconds";
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export const fetchRemoteRelease = Effect.fn("ProviderPluginInstaller.fetchRemoteRelease")(
  function* (url: string) {
    const source = yield* Effect.try({
      try: () => validateRemoteProviderUrl(url),
      catch: () =>
        new ProviderInstallationError({
          problem: "Use the HTTPS address of a plugin, without a username, password, or # part.",
        }),
    });
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http.get(source, { acceptJson: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({
            problem: "Cannot download this plugin.",
            cause: cause.reason._tag,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new ProviderInstallationError({
        problem: `The plugin's address returned HTTP ${response.status}.`,
      });
    }
    const mediaType = response.headers["content-type"]?.split(";", 1)[0]?.trim() ?? "";
    if (!/^application\/(?:json|[\w.-]+\+json)$/i.test(mediaType)) {
      return yield* new ProviderInstallationError({
        problem:
          "This address does not serve a T3 Code plugin. Use the address of its provider.json file.",
      });
    }
    const tooLarge = new ProviderInstallationError({
      problem: "The plugin's provider.json file is larger than 64 KiB.",
    });
    if (Number(response.headers["content-length"]) > MAX_DESCRIPTOR_BYTES) return yield* tooLarge;

    const bytes = new Uint8Array(MAX_DESCRIPTOR_BYTES);
    let size = 0;
    yield* response.stream.pipe(
      Stream.mapError(
        (cause) =>
          new ProviderInstallationError({
            problem: "The plugin download was interrupted. Try again.",
            cause: cause.reason._tag,
          }),
      ),
      Stream.runForEach((chunk) => {
        if (size + chunk.byteLength > MAX_DESCRIPTOR_BYTES) return Effect.fail(tooLarge);
        bytes.set(chunk, size);
        size += chunk.byteLength;
        return Effect.void;
      }),
    );
    const release = yield* Effect.try({
      try: () => {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
        return resolveRemoteProviderRelease(decodeJson(text), source);
      },
      catch: () =>
        new ProviderInstallationError({
          problem:
            "This address does not serve a T3 Code plugin. Use the address of its provider.json file.",
        }),
    });
    return { source, release };
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit", redirect: "error" }),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.timeoutOrElse({
    duration: DESCRIPTOR_TIMEOUT,
    orElse: () =>
      Effect.fail(new ProviderInstallationError({ problem: "The plugin download timed out." })),
  }),
);
