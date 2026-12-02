import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { SecretProviderId, SecretProviderKind } from "@t3tools/contracts";
import type { SecretProviderPluginSelection } from "@t3tools/plugin-api/secret-provider-release";
import { secretProviderHostCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
import * as Resolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as Catalog from "./SecretProviderCatalog.ts";

const kind = SecretProviderKind.make("test_vault");
const configFields = [{ key: "account", label: "Account", required: true, maxLength: 64 }] as const;
const descriptor = {
  kind,
  label: "Test vault",
  referencePlaceholder: "test://item",
  invalidReferenceMessage: "Use a test reference.",
  configFields,
};
const selection = (pluginId = "example/vault", enabled = true): SecretProviderPluginSelection => ({
  format: 1,
  plugins: [
    {
      enabled,
      release: {
        format: 1,
        pluginId,
        releaseId: "one",
        ...secretProviderHostCompatibility,
        providers: [{ localId: "vault", ...descriptor }],
        artifacts: {
          node: { entry: "https://example.test/mf-manifest.json", expose: "./secret-provider" },
        },
      },
    },
  ],
});
const remote = (read: () => Effect.Effect<unknown> = () => Effect.succeed(["value"])) => ({
  secretProviderPlugin: {
    pluginId: "example/vault",
    releaseId: "one",
    hostApiVersion: secretProviderHostCompatibility.hostApiVersion,
    target: "node",
    providers: [
      {
        localId: "vault",
        kind,
        driver: {
          kind,
          definition: {
            ...descriptor,
            configSchema: Schema.Struct({ account: Schema.String }),
            isReference: (value: string) => value.startsWith("test://"),
          },
          read,
        },
      },
    ],
  },
});
const configured = {
  [SecretProviderId.make("personal")]: { kind, label: "Personal", config: { account: "a" } },
};
const reference = { provider: SecretProviderId.make("personal"), reference: "test://item" };
const testConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-catalog-test-" });

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))(
  "federated secret provider catalog",
  (it) => {
    it.effect(
      "preserves ownership across omission, disabled and failed loads without letting another plugin adopt it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const ledger = path.join(stateDir, "secret-provider-plugin-owners.json");
          const first = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(Catalog.layerFromSelection(selection(), async () => remote())),
          );
          expect(first.descriptors).toContainEqual({ ...descriptor, available: true });
          const saved = yield* fs.readFileString(ledger);
          for (const selected of [
            selection("example/vault", false),
            { format: 1, plugins: [] },
            selection(),
          ]) {
            const catalog = yield* Catalog.SecretProviderCatalog.pipe(
              Effect.provide(
                Catalog.layerFromSelection(selected, async () => {
                  throw new Error("unavailable");
                }),
              ),
            );
            expect(catalog.drivers.some((driver) => driver.kind === kind)).toBe(false);
            expect(yield* fs.readFileString(ledger)).toBe(saved);
          }
          const rejected = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(
              Catalog.layerFromSelection(selection("another/vault"), async () => remote()),
            ),
            Effect.result,
          );
          expect(rejected).toMatchObject({ _tag: "Failure", failure: { stage: "ownership" } });
          expect(yield* fs.readFileString(ledger)).toBe(saved);
          const restored = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(Catalog.layerFromSelection(selection(), async () => remote())),
          );
          expect(restored.descriptors).toContainEqual({ ...descriptor, available: true });
        }).pipe(Effect.provide(testConfig())),
    );

    it.effect("refuses mismatched exports and incompatible releases before exposing a driver", () =>
      Effect.gen(function* () {
        let loads = 0;
        const original = selection();
        const selected = {
          ...original,
          plugins: [
            { enabled: true, release: { ...original.plugins[0]!.release, effectVersion: "wrong" } },
          ],
        };
        const unavailable = yield* Catalog.SecretProviderCatalog.pipe(
          Effect.provide(
            Catalog.layerFromSelection(selected, async () => {
              loads++;
              return remote();
            }),
          ),
        );
        expect(loads).toBe(0);
        expect(unavailable.descriptors).toContainEqual({ ...descriptor, available: false });
        for (const mismatch of [
          {
            ...remote(),
            secretProviderPlugin: { ...remote().secretProviderPlugin, target: "web" },
          },
          {
            ...remote(),
            secretProviderPlugin: { ...remote().secretProviderPlugin, releaseId: "other" },
          },
          {
            ...remote(),
            secretProviderPlugin: { ...remote().secretProviderPlugin, providers: [] },
          },
          {
            secretProviderPlugin: {
              ...remote().secretProviderPlugin,
              providers: [{
                ...remote().secretProviderPlugin.providers[0]!,
                driver: {
                  ...remote().secretProviderPlugin.providers[0]!.driver,
                  status: () => Effect.succeed({ status: "ready" }),
                },
              }],
            },
          },
        ]) {
          const catalog = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(Catalog.layerFromSelection(original, async () => mismatch)),
          );
          expect(catalog.descriptors).toContainEqual({ ...descriptor, available: false });
        }
      }).pipe(Effect.provide(testConfig())),
    );

    it.effect(
      "fails malformed driver responses closed and never serves cached values after catalog scope closes",
      () =>
        Effect.gen(function* () {
          for (const value of [["too", "many"], [7], "not-an-array"]) {
            const answers = yield* Effect.gen(function* () {
              const catalog = yield* Catalog.SecretProviderCatalog;
              const resolver = yield* Resolver.make({
                drivers: catalog.drivers,
                isAvailable: catalog.isAvailable,
                secretProviders: Effect.succeed(configured),
              });
              return yield* resolver.read([reference]);
            }).pipe(
              Effect.provide(
                Catalog.layerFromSelection(selection(), async () =>
                  remote(() => Effect.succeed(value)),
                ),
              ),
            );
            expect(answers).toEqual([undefined]);
          }
          const resolver = yield* Effect.gen(function* () {
            const catalog = yield* Catalog.SecretProviderCatalog;
            const resolver = yield* Resolver.make({
              drivers: catalog.drivers,
              isAvailable: catalog.isAvailable,
              secretProviders: Effect.succeed(configured),
            });
            expect(yield* resolver.read([reference])).toEqual(["value"]);
            return resolver;
          }).pipe(Effect.provide(Catalog.layerFromSelection(selection(), async () => remote())));
          expect(yield* resolver.read([reference])).toEqual([undefined]);
        }).pipe(Effect.provide(testConfig())),
    );
    it.effect(
      "bounds declared native capabilities and closes them with the catalog without changing ordinary reads",
      () =>
        Effect.gen(function* () {
          const capabilities = ["status", "unlock", "interactiveRead"] as const;
          const original = selection();
          const selected = {
            ...original,
            plugins: [{
              ...original.plugins[0]!,
              release: {
                ...original.plugins[0]!.release,
                providers: [{ localId: "vault", ...descriptor, capabilities }],
              },
            }],
          };
          const loaded = remote();
          const provider = loaded.secretProviderPlugin.providers[0]!;
          let interactions = 0;
          let statusCalls = 0;
          let unlockCalls = 0;
          let malformed = false;
          const interactive = {
            secretProviderPlugin: {
              ...loaded.secretProviderPlugin,
              providers: [{
                ...provider,
                driver: {
                  ...provider.driver,
                  definition: { ...provider.driver.definition, capabilities },
                  status: () => Effect.sync(() => {
                    statusCalls++;
                    return malformed
                      ? { status: "unavailable", reason: "private-output" }
                      : { status: "ready", privateOutput: "must-not-escape" };
                  }),
                  unlock: () => Effect.sync(() => {
                    unlockCalls++;
                    return { status: "cancelled" };
                  }),
                  readWithInteraction: () => Effect.sync(() => {
                    interactions++;
                    return ["native-value"];
                  }),
                },
              }],
            },
          };
          const driver = yield* Effect.gen(function* () {
            const catalog = yield* Catalog.SecretProviderCatalog;
            const driver = catalog.drivers.find((candidate) => candidate.kind === kind);
            if (!driver?.status || !driver.unlock || !driver.readWithInteraction)
              return yield* Effect.die("Expected declared native capabilities");
            const resolver = yield* Resolver.make({
              drivers: catalog.drivers,
              isAvailable: catalog.isAvailable,
              secretProviders: Effect.succeed(configured),
            });
            expect(yield* resolver.read([reference])).toEqual(["value"]);
            expect(interactions).toBe(0);
            expect(yield* driver.status({ account: "a" })).toEqual({ status: "ready" });
            malformed = true;
            expect(yield* driver.status({ account: "a" })).toEqual({
              status: "unavailable", reason: "failed",
            });
            expect(yield* driver.unlock({ account: "a" })).toEqual({ status: "cancelled" });
            expect(yield* driver.readWithInteraction({ account: "a" }, ["test://item"])).toEqual([
              "native-value",
            ]);
            return driver;
          }).pipe(Effect.provide(Catalog.layerFromSelection(selected, async () => interactive)));
          expect(yield* driver.status!({ account: "a" })).toEqual({
            status: "unavailable", reason: "failed",
          });
          expect(yield* driver.unlock!({ account: "a" })).toEqual({
            status: "unavailable", reason: "failed",
          });
          expect(yield* driver.readWithInteraction!({ account: "a" }, ["test://item"])).toEqual([
            undefined,
          ]);
          expect({ statusCalls, unlockCalls, interactions }).toEqual({
            statusCalls: 2, unlockCalls: 1, interactions: 1,
          });
        }).pipe(Effect.provide(testConfig())),
    );
  },
);
