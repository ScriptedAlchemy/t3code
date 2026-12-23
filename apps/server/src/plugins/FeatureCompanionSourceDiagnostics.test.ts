import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const location = "releases.example.test/companion/";
const remote = `https://${location}`;
const username = "companion-test-user";
const password = "companion-test-password";
const queryToken = "companion-test-query-token";
const fragmentToken = "companion-test-fragment-token";
const credentialed = `https://${username}:${password}@${location}`;
const uncachedPin = "0".repeat(64);

function stubFetch(respond: () => Response) {
  const requested: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    requested.push(input instanceof Request ? input.url : String(input));
    return respond();
  };
  return { requested, fetch };
}

function expectSafeFailure(failure: ProviderInstallationError, message: string) {
  expect(failure).toBeInstanceOf(ProviderInstallationError);
  expect(failure.message).toBe(message);
  for (const diagnostic of [
    String(failure),
    JSON.stringify(failure),
    NodeUtil.inspect(failure, { depth: null, customInspect: false }),
    String(failure.cause),
    NodeUtil.inspect(failure.cause, { depth: null, customInspect: false }),
  ]) {
    for (const secret of [username, password, queryToken, fragmentToken]) {
      expect(diagnostic).not.toContain(secret);
    }
  }
}

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion source diagnostics",
  (it) => {
    it.effect.each([
      ["plain HTTP", `http://${location}`],
      ["a file URL", "file:///not-a-companion"],
      ["URL credentials", credentialed],
      ["a URL query", `${remote}?token=${queryToken}`],
      ["a URL fragment", `${remote}#${fragmentToken}`],
    ] as const)("refuses %s before fetching or writing activation", ([, source]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const server = stubFetch(() => new Response(null, { status: 404 }));
        const failure = yield* service
          .enable(source, uncachedPin)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, server.fetch), Effect.flip);

        expect(server.requested).toEqual([]);
        expect(yield* fs.exists(path.join(stateDir, "feature-artifacts", "activation.json"))).toBe(
          false,
        );
        expectSafeFailure(
          failure,
          "Use a local directory or an HTTPS companion URL without credentials, query or fragment.",
        );
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      ["HTTP 404", "The address of the plugin file returned HTTP 404."],
      ["a network failure", "Cannot download the plugin file. Check the address and the network."],
    ] as const)("keeps activation unchanged after %s", ([kind, message]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const initial = yield* writeCompanion(source, { hosted: true });
        const service = yield* installer(stateDir);
        yield* service.enable(source, initial.pin);
        const activationPath = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activationPath);
        const server = stubFetch(() => {
          if (kind === "HTTP 404") return new Response(credentialed, { status: 404 });
          throw new TypeError(`Could not connect to ${credentialed}`);
        });

        const failure = yield* service
          .enable(remote, uncachedPin)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, server.fetch), Effect.flip);

        expect(server.requested).toEqual([`${remote}federation-artifacts.json`]);
        expect(yield* fs.readFileString(activationPath)).toBe(before);
        expectSafeFailure(failure, message);
      }).pipe(Effect.scoped),
    );
  },
);
