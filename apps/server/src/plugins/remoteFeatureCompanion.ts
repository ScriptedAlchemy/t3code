import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Stream from "effect/Stream";

const COMPANION_FILE_TIMEOUT = "5 minutes";

const failure = (problem: string, cause?: unknown) =>
  new ProviderInstallationError(cause === undefined ? { problem } : { problem, cause });

const isByteCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

export const readRemoteCompanionFile = Effect.fn("FeatureCompanionInstaller.readRemoteFile")(
  function* (url: URL, maxBytes: number, exactSize?: number) {
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
      return yield* failure("Remote companion files require an HTTPS URL without credentials.");
    }
    if (!isByteCount(maxBytes) || (exactSize !== undefined && !isByteCount(exactSize))) {
      return yield* failure("Invalid remote companion file size.");
    }
    if (exactSize !== undefined && exactSize > maxBytes) {
      return yield* failure("Remote companion file exceeds its size limit.");
    }
    const limit = exactSize ?? maxBytes;
    const overLimit =
      exactSize === undefined
        ? failure("Remote companion file exceeds its size limit.")
        : failure("Remote companion file does not match its declared size.");

    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* http
      .get(url.href, { headers: { "accept-encoding": "identity" } })
      .pipe(
        Effect.mapError((cause) =>
          failure("Cannot fetch remote companion file.", cause.reason._tag),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* failure(`Remote companion file returned HTTP ${response.status}.`);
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
      Stream.mapError((cause) => failure("Cannot read remote companion file.", cause.reason._tag)),
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > limit) return Effect.fail(overLimit);
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    if (exactSize !== undefined && size !== exactSize) {
      return yield* failure("Remote companion file does not match its declared size.");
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
  Effect.timeoutOrElse({
    duration: COMPANION_FILE_TIMEOUT,
    orElse: () => Effect.fail(failure("Remote companion file download timed out.")),
  }),
);
