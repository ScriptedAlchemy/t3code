import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "effect-rstest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import type { SecretProviderPluginSelection } from "@t3tools/plugin-api/secret-provider-release";
import { secretProviderHostCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
import * as Resolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { onePasswordRelease } from "@t3tools/secret-provider-onepassword/release";
import { driver as onePassword } from "@t3tools/secret-provider-onepassword/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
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

    it.effect("bounds a selected replacement even when it occupies a built-in slot", () =>
      Effect.gen(function* () {
        const release = onePasswordRelease("https://example.test/mf-manifest.json");
        const started = yield* Deferred.make<void>();
        const reply = yield* Deferred.make<ReadonlyArray<string>>();
        const driver = {
          ...onePassword,
          read: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))),
        };
        const layer = Catalog.layerFromSelection(
          { format: 1, plugins: [{ enabled: true, release }] },
          async () => ({
            secretProviderPlugin: {
              ...release,
              target: "node",
              providers: [{ localId: driver.kind, kind: driver.kind, driver }],
            },
          }),
        );
        yield* Effect.gen(function* () {
          const catalog = yield* Catalog.SecretProviderCatalog;
          const selected = catalog.drivers.find((entry) => entry.kind === driver.kind)!;
          const read = yield* selected
            .read({ account: "a" }, ["op://vault/item/field"])
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* TestClock.adjust("46 seconds");
          yield* Deferred.succeed(reply, ["late"]);
          expect(yield* Fiber.join(read)).toEqual([undefined]);
        }).pipe(Effect.provide(layer));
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
  },
);
