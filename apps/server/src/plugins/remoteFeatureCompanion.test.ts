import { describe, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { readRemoteCompanionFile } from "./remoteFeatureCompanion.ts";

const source = new URL("https://releases.example.test/companion/bin/tracedecay");

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function serve(
  respond: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: Array<FetchCall> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, fetch };
}

function chunked(chunks: ReadonlyArray<Uint8Array>, headers?: Record<string, string>) {
  const pulled: Array<number> = [];
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk === undefined) return controller.close();
      pulled.push(index);
      index += 1;
      controller.enqueue(chunk);
    },
  });
  return { pulled, response: new Response(body, { status: 200, ...(headers ? { headers } : {}) }) };
}

const read = (server: ReturnType<typeof serve>, url: URL, maxBytes: number, exactSize?: number) =>
  readRemoteCompanionFile(url, maxBytes, exactSize).pipe(
    Effect.provideService(FetchHttpClient.Fetch, server.fetch),
  );

const problem = (effect: Effect.Effect<Uint8Array, { readonly problem: string }>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.problem),
  );

describe("readRemoteCompanionFile", () => {
  it.effect("returns the exact body bytes without forwarding credentials", () =>
    Effect.gen(function* () {
      const body = new Uint8Array([0, 1, 2, 254, 255]);
      const server = serve(() => new Response(body, { status: 200 }));

      const bytes = yield* read(server, source, 16, body.byteLength);

      expect(bytes).toEqual(body);
      expect(server.calls).toHaveLength(1);
      expect(server.calls[0]?.url).toBe(source.href);
      expect(server.calls[0]?.init?.credentials).toBe("omit");
      expect(server.calls[0]?.init?.redirect).toBe("error");
    }),
  );

  it.effect("accepts any body within the limit when no exact size is pinned", () =>
    Effect.gen(function* () {
      const server = serve(() => new Response("abc", { status: 200 }));
      const bytes = yield* read(server, source, 3);
      expect(new TextDecoder().decode(bytes)).toBe("abc");
    }),
  );

  it.effect("rejects non-HTTPS and credentialed URLs before any request", () =>
    Effect.gen(function* () {
      const server = serve(() => new Response("never", { status: 200 }));
      for (const url of [
        "http://releases.example.test/bin",
        "file:///etc/passwd",
        "https://user:secret@releases.example.test/bin",
        "https://user@releases.example.test/bin",
      ]) {
        expect(yield* problem(read(server, new URL(url), 16))).toBe(
          "Remote plugin files require an HTTPS URL without credentials.",
        );
      }
      expect(server.calls).toEqual([]);
    }),
  );

  it.effect("rejects invalid size bounds before any request", () =>
    Effect.gen(function* () {
      const server = serve(() => new Response("never", { status: 200 }));
      expect(yield* problem(read(server, source, -1))).toBe("Invalid remote plugin file size.");
      expect(yield* problem(read(server, source, 1.5))).toBe("Invalid remote plugin file size.");
      expect(yield* problem(read(server, source, 8, Number.NaN))).toBe(
        "Invalid remote plugin file size.",
      );
      expect(yield* problem(read(server, source, 8, 9))).toBe(
        "The plugin file is larger than allowed.",
      );
      expect(server.calls).toEqual([]);
    }),
  );

  it.effect("refuses to follow redirects", () =>
    Effect.gen(function* () {
      // Stands in for fetch: a followed redirect would reach a host that answers.
      const server = serve((_url, init) => {
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return new Response("elsewhere", { status: 200 });
      });
      expect(yield* problem(read(server, source, 64))).toBe(
        "Cannot download the plugin file. Check the address and the network.",
      );

      const manual = serve(
        () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }),
      );
      expect(yield* problem(read(manual, source, 64))).toBe(
        "The address of the plugin file returned HTTP 302.",
      );
      expect(manual.calls).toHaveLength(1);
    }),
  );

  it.effect("rejects unsuccessful statuses", () =>
    Effect.gen(function* () {
      for (const status of [404, 500]) {
        const server = serve(() => new Response("nope", { status }));
        expect(yield* problem(read(server, source, 64))).toBe(
          `The address of the plugin file returned HTTP ${status}.`,
        );
      }
    }),
  );

  it.effect("rejects an oversized Content-Length without reading the body", () =>
    Effect.gen(function* () {
      const stream = chunked([new Uint8Array(4), new Uint8Array(4)], { "content-length": "8" });
      const server = serve(() => stream.response);
      expect(yield* problem(read(server, source, 4))).toBe(
        "The plugin file is larger than allowed.",
      );
      expect(stream.pulled.length).toBeLessThanOrEqual(1);
    }),
  );

  it.effect("rejects a Content-Length that differs from the pinned size", () =>
    Effect.gen(function* () {
      const server = serve(
        () => new Response("abc", { status: 200, headers: { "content-length": "3" } }),
      );
      expect(yield* problem(read(server, source, 16, 4))).toBe(
        "Remote plugin file does not match its declared size.",
      );
    }),
  );

  it.effect("stops streaming once actual bytes exceed the limit despite an absent length", () =>
    Effect.gen(function* () {
      const stream = chunked([
        new Uint8Array(3),
        new Uint8Array(3),
        new Uint8Array(3),
        new Uint8Array(3),
        new Uint8Array(3),
      ]);
      const server = serve(() => stream.response);
      expect(yield* problem(read(server, source, 5))).toBe(
        "The plugin file is larger than allowed.",
      );
      expect(stream.pulled.length).toBeLessThan(5);
    }),
  );

  it.effect("bounds actual bytes when Content-Length understates the body", () =>
    Effect.gen(function* () {
      const stream = chunked([new Uint8Array(4), new Uint8Array(4), new Uint8Array(4)], {
        "content-length": "4",
      });
      const server = serve(() => stream.response);
      const error = yield* problem(read(server, source, 8));
      expect(error).toBe("The plugin file is larger than allowed.");

      const pinned = chunked([new Uint8Array(4), new Uint8Array(4)], { "content-length": "4" });
      const pinnedServer = serve(() => pinned.response);
      expect(yield* problem(read(pinnedServer, source, 64, 4))).toBe(
        "Remote plugin file does not match its declared size.",
      );
    }),
  );

  it.effect("rejects a body shorter than the pinned size", () =>
    Effect.gen(function* () {
      const server = serve(() => new Response("abc", { status: 200 }));
      expect(yield* problem(read(server, source, 16, 4))).toBe(
        "Remote plugin file does not match its declared size.",
      );
    }),
  );

  it.effect("fails with a timeout when the server never finishes", () =>
    Effect.gen(function* () {
      const server = serve(
        () =>
          new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), {
            status: 200,
          }),
      );
      const fiber = yield* Effect.forkChild(problem(read(server, source, 64)));
      yield* TestClock.adjust("5 minutes");
      expect(yield* Fiber.join(fiber)).toBe("The plugin file download timed out.");
    }),
  );
});
