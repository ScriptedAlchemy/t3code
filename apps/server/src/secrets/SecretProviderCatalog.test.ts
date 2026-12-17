import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { SecretProviderId, SecretProviderKind } from "@t3tools/contracts";
import type { SecretProviderPluginSelection } from "@t3tools/plugin-api/secret-provider-release";
import { secretProviderHostCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
import * as Resolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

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
          const first = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(Catalog.layerFromSelection(selection(), async () => remote())),
          );
          expect(first.descriptors).toContainEqual({ ...descriptor, available: true });
          for (const selected of [
            selection("example/vault", false),
            { format: 1, plugins: [] },
            selection(),
          ]) {
            const available = yield* Catalog.SecretProviderCatalog.pipe(
              Effect.map((catalog) => catalog.isAvailable(kind)),
              Effect.provide(
                Catalog.layerFromSelection(selected, async () => {
                  throw new Error("unavailable");
                }),
              ),
            );
            expect(available).toBe(false);
          }
          const rejected = yield* Catalog.SecretProviderCatalog.pipe(
            Effect.provide(
              Catalog.layerFromSelection(selection("another/vault"), async () => remote()),
            ),
            Effect.result,
          );
          expect(rejected).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "SecretProviderPluginError", stage: "ownership" },
          });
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
              providers: [
                {
                  ...remote().secretProviderPlugin.providers[0]!,
                  driver: {
                    ...remote().secretProviderPlugin.providers[0]!.driver,
                    status: () => Effect.succeed({ status: "ready" }),
                  },
                },
              ],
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
      "keeps vault diagnostics out of host logs and traces while returning the credential",
      () =>
        Effect.gen(function* () {
          const messages: unknown[] = [];
          const logger = Logger.make(({ message }) => {
            messages.push(message);
          });
          const spans: Tracer.NativeSpan[] = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          });
          const value = "synthetic-vault-credential";
          const answers = yield* Effect.gen(function* () {
            const catalog = yield* Catalog.SecretProviderCatalog;
            const resolver = yield* Resolver.make({
              drivers: catalog.drivers,
              isAvailable: catalog.isAvailable,
              secretProviders: Effect.succeed(configured),
            });
            const answers = yield* resolver.read([reference]);
            yield* Effect.logWarning("host diagnostic");
            return answers;
          }).pipe(
            Effect.provide(
              Catalog.layerFromSelection(selection(), async () =>
                remote(() =>
                  Effect.logWarning(value).pipe(
                    Effect.andThen(Effect.annotateCurrentSpan({ credential: value })),
                    Effect.andThen(
                      Effect.annotateCurrentSpan({ credential: value }).pipe(
                        Effect.withSpan("vault read"),
                      ),
                    ),
                    Effect.as([value]),
                  ),
                ),
              ),
            ),
            Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
            Effect.withTracer(tracer),
          );
          expect(answers).toEqual([value]);
          expect(JSON.stringify(messages)).toContain("host diagnostic");
          expect(JSON.stringify(messages)).not.toContain(value);
          expect(spans.map((span) => span.name)).toContain("SecretResolver.read");
          expect(spans.flatMap((span) => [...span.attributes.values()])).not.toContain(value);
        }).pipe(Effect.provide(testConfig())),
    );

    it.effect(
      "skips a vault whose configuration decoder fails and still reads the other accounts",
      () =>
        Effect.gen(function* () {
          const broken = SecretProviderId.make("broken");
          const enabled = remote().secretProviderPlugin;
          const provider = enabled.providers[0]!;
          const configSchema = Schema.Struct({
            account: Schema.String.check(
              Schema.makeFilter((account) => {
                if (account === "broken") throw new Error("synthetic-vault-diagnostic");
                return true;
              }),
            ),
          });
          const answers = yield* Effect.gen(function* () {
            const catalog = yield* Catalog.SecretProviderCatalog;
            const resolver = yield* Resolver.make({
              drivers: catalog.drivers,
              isAvailable: catalog.isAvailable,
              secretProviders: Effect.succeed({
                ...configured,
                [broken]: { kind, label: "Broken", config: { account: "broken" } },
              }),
            });
            return yield* resolver.read([{ ...reference, provider: broken }, reference]);
          }).pipe(
            Effect.provide(
              Catalog.layerFromSelection(selection(), async () => ({
                secretProviderPlugin: {
                  ...enabled,
                  providers: [
                    {
                      ...provider,
                      driver: {
                        ...provider.driver,
                        definition: { ...provider.driver.definition, configSchema },
                      },
                    },
                  ],
                },
              })),
            ),
          );
          expect(answers).toEqual([undefined, "value"]);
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
            plugins: [
              {
                ...original.plugins[0]!,
                release: {
                  ...original.plugins[0]!.release,
                  providers: [{ localId: "vault", ...descriptor, capabilities }],
                },
              },
            ],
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
              providers: [
                {
                  ...provider,
                  driver: {
                    ...provider.driver,
                    definition: { ...provider.driver.definition, capabilities },
                    status: () =>
                      Effect.sync(() => {
                        statusCalls++;
                        return malformed
                          ? { status: "unavailable", reason: "private-output" }
                          : { status: "ready", privateOutput: "must-not-escape" };
                      }),
                    unlock: () =>
                      Effect.sync(() => {
                        unlockCalls++;
                        return { status: "cancelled" };
                      }),
                    readWithInteraction: () =>
                      Effect.sync(() => {
                        interactions++;
                        return ["native-value"];
                      }),
                  },
                },
              ],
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
              status: "unavailable",
              reason: "failed",
            });
            expect(yield* driver.unlock({ account: "a" })).toEqual({ status: "cancelled" });
            expect(yield* driver.readWithInteraction({ account: "a" }, ["test://item"])).toEqual([
              "native-value",
            ]);
            return driver;
          }).pipe(Effect.provide(Catalog.layerFromSelection(selected, async () => interactive)));
          expect(yield* driver.status!({ account: "a" })).toEqual({
            status: "unavailable",
            reason: "failed",
          });
          expect(yield* driver.unlock!({ account: "a" })).toEqual({
            status: "unavailable",
            reason: "failed",
          });
          expect(yield* driver.readWithInteraction!({ account: "a" }, ["test://item"])).toEqual([
            undefined,
          ]);
          expect({ statusCalls, unlockCalls, interactions }).toEqual({
            statusCalls: 2,
            unlockCalls: 1,
            interactions: 1,
          });
        }).pipe(Effect.provide(testConfig())),
    );
  },
);
