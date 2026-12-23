import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import { validateManifestUrl } from "@t3tools/plugin-api/release";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Stream from "effect/Stream";

const PLUGIN_FILE_TIMEOUT = "5 minutes";

const failure = (problem: string, cause?: unknown) =>
  new ProviderInstallationError(cause === undefined ? { problem } : { problem, cause });

const isByteCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Reads bytes the caller verifies. Plain HTTP works on loopback only. */
export const readRemotePluginFile = Effect.fn("PluginInstaller.readRemoteFile")(
  function* (
    url: URL,
    maxBytes: number,
    {
      exactSize,
      what = "plugin file",
    }: {
      readonly exactSize?: number | undefined;
      readonly what?: string;
      readonly timeout?: Duration.Input;
    } = {},
  ) {
    yield* Effect.try({
      try: () => validateManifestUrl(url.href),
      catch: () => failure(`Remote ${what}s require an HTTPS URL without credentials.`),
    });
    if (!isByteCount(maxBytes) || (exactSize !== undefined && !isByteCount(exactSize))) {
      return yield* failure(`Invalid remote ${what} size.`);
    }
    if (exactSize !== undefined && exactSize > maxBytes) {
      return yield* failure(`The ${what} is larger than allowed.`);
    }
    const limit = exactSize ?? maxBytes;
    const overLimit =
      exactSize === undefined
        ? failure(`The ${what} is larger than allowed.`)
        : failure(`Remote ${what} does not match its declared size.`);

    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http
      .get(url.href, { headers: { "accept-encoding": "identity" } })
      .pipe(
        Effect.mapError((cause) =>
          failure(
            `Cannot download the ${what}. Check the address and the network.`,
            cause.reason._tag,
          ),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* failure(`The address of the ${what} returned HTTP ${response.status}.`);
    }
    // Content-Length counts encoded bytes, so it only predicts the body when nothing decodes it.
    const encoding = response.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
    const declared = response.headers["content-length"];
    if (encoding === "identity" && declared !== undefined && /^\d+$/.test(declared)) {
      const length = Number(declared);
      if (length > limit || (exactSize !== undefined && length !== exactSize)) {
        return yield* overLimit;
      }
    }

    const chunks: Array<Uint8Array> = [];
    let size = 0;
    yield* response.stream.pipe(
      Stream.mapError((cause) =>
        failure(`The ${what} download was interrupted.`, cause.reason._tag),
      ),
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > limit) return Effect.fail(overLimit);
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    if (exactSize !== undefined && size !== exactSize) {
      return yield* failure(`Remote ${what} does not match its declared size.`);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { credentials: "omit", redirect: "error" }),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  (effect, _url, _maxBytes, { what = "plugin file", timeout = PLUGIN_FILE_TIMEOUT } = {}) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () => Effect.fail(failure(`The ${what} download timed out.`)),
    }),
);

export const readRemoteCompanionFile = (url: URL, maxBytes: number, exactSize?: number) =>
  readRemotePluginFile(url, maxBytes, { exactSize, what: "plugin file" });
