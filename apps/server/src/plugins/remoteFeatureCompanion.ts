import {
  FEATURE_COMPANION_MANIFEST,
  isCompanionArchive,
} from "@t3tools/plugin-api/feature-installation";
import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import { validateManifestUrl } from "@t3tools/plugin-api/release";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Stream from "effect/Stream";

import { unpackCompanionArchive } from "./companionArchive.ts";

const PLUGIN_FILE_TIMEOUT = "5 minutes";
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;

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

/**
 * Reads files of a companion from its directory, its manifest's address or its npm package. The
 * caller verifies them. A package is downloaded once, when this opens it.
 */
export const openRemoteCompanion = Effect.fn("PluginInstaller.openRemoteCompanion")(function* (
  source: URL,
) {
  if (isCompanionArchive(source)) {
    const archive = yield* readRemotePluginFile(source, MAX_ARCHIVE_BYTES, {
      what: "plugin archive",
    });
    const files = yield* unpackCompanionArchive(archive);
    return (file: string, maxBytes: number, exactSize?: number) => {
      const bytes = files.get(file);
      if (!bytes) return Effect.fail(failure(`The plugin archive has no ${file}.`));
      return bytes.length > maxBytes || (exactSize !== undefined && bytes.length !== exactSize)
        ? Effect.fail(failure(`The plugin archive holds a ${file} of the wrong size.`))
        : Effect.succeed(bytes);
    };
  }
  const base = new URL(source);
  if (!base.pathname.endsWith("/") && !base.pathname.endsWith("/" + FEATURE_COMPANION_MANIFEST)) {
    base.pathname += "/";
  }
  return (file: string, maxBytes: number, exactSize?: number) =>
    readRemoteCompanionFile(new URL(file, base), maxBytes, exactSize);
});
