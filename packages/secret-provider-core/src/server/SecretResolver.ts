// Reads secrets that settings point at through a configured secret provider. Each read, including
// a failed one, is held for the server's life so rebuilds never re-prompt an unlock; `invalidate`
// (the Settings refresh) and a `fresh` read are the only ways to read again.
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { SecretProviderKind, ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { SecretProviderDriver, SecretProviderDriverServices } from "./driver.ts";

export interface SecretGuard {
  readonly isCurrent: () => boolean;
  readonly revoked: Effect.Effect<void>;
}

export class SecretResolver extends Context.Service<
  SecretResolver,
  {
    /**
     * Values in input order; `undefined` marks a reference that could not be read. `fresh` asks the
     * provider again and returns what it answered, but an unreadable or empty answer does not
     * replace a value that is already held.
     */
    readonly read: (
      references: ReadonlyArray<SecretReference>,
      options?: {
        readonly fresh?: boolean;
        /** Pins each cached answer at the point of read. Fresh probes can bypass the cache. */
        readonly onGuard?: (guard: SecretGuard) => void;
      },
    ) => Effect.Effect<ReadonlyArray<string | undefined>>;
    /** Forgets the given references, or every reference, so the next read asks the provider again. */
    readonly invalidate: (references?: ReadonlyArray<SecretReference>) => Effect.Effect<void>;
    /** The name the user gave a secret provider, or its id when it has none or is gone. */
    readonly label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
  }
>()("@t3tools/secret-provider-core/server/SecretResolver") {}

const cacheKey = (reference: SecretReference) =>
  `${reference.provider}\u0000${reference.reference}`;

interface CachedSecret {
  // A provider whose config changed, such as another account, reads again.
  readonly config: string;
  readonly value: string | undefined;
  revoked?: Deferred.Deferred<void>;
}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

interface ReadablePlan {
  readonly driver: SecretProviderDriver;
  readonly config: unknown;
  readonly configKey: string;
}

export const make = Effect.fn("SecretResolver.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"]>;
  readonly isAvailable?: (kind: SecretProviderKind) => boolean;
}) {
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const driversByKind = new Map(
    options.drivers.map((driver) => [
      driver.kind,
      { driver, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
    ]),
  );
  const cache = new Map<string, CachedSecret>();
  const semaphore = yield* Semaphore.make(1);

  // Only a provider this build can read is cached; anything else fails fast and is checked again
  // on the next read.
  const planFor = (
    providers: ServerSettings["secretProviders"],
    reference: SecretReference,
  ): ReadablePlan | undefined => {
    const provider = providers[reference.provider];
    const entry = provider === undefined ? undefined : driversByKind.get(provider.kind);
    if (
      provider === undefined ||
      entry === undefined ||
      options.isAvailable?.(provider.kind) === false
    )
      return undefined;
    const { driver, decodeConfig } = entry;
    try {
      if (!driver.definition.isReference(reference.reference)) return undefined;
      const config = decodeConfig(provider.config);
      return Option.isNone(config)
        ? undefined
        : {
            driver,
            config: config.value,
            configKey: JSON.stringify([provider.kind, config.value]),
          };
    } catch {
      return undefined;
    }
  };

  const isCached = (reference: SecretReference, plan: ReadablePlan) =>
    options.isAvailable?.(plan.driver.kind) !== false &&
    cache.get(cacheKey(reference))?.config === plan.configKey;

  const evict = (key: string) => {
    const revoked = cache.get(key)?.revoked;
    cache.delete(key);
    if (revoked) Deferred.doneUnsafe(revoked, Effect.void);
  };

  const answer = (
    references: ReadonlyArray<SecretReference>,
    plans: ReadonlyArray<ReadablePlan | undefined>,
    onGuard?: (guard: SecretGuard) => void,
  ) =>
    references.map((reference, index) => {
      const plan = plans[index];
      if (!plan || !isCached(reference, plan)) return undefined;
      const entry = cache.get(cacheKey(reference));
      if (entry && onGuard) {
        const revoked = (entry.revoked ??= Deferred.makeUnsafe<void>());
        onGuard({
          isCurrent: () => !Deferred.isDoneUnsafe(revoked),
          revoked: Deferred.await(revoked),
        });
      }
      return entry?.value;
    });

  // Cache hits answer without the lock, so a read waiting on an unlock never stalls a cached one.
  const read: SecretResolver["Service"]["read"] = Effect.fn("SecretResolver.read")(function* (
    references,
    readOptions,
  ) {
    const fresh = readOptions?.fresh === true;
    const isMissingFor =
      (plans: ReadonlyArray<ReadablePlan | undefined>) =>
      (reference: SecretReference, index: number) => {
        const plan = plans[index];
        return plan !== undefined && (fresh || !isCached(reference, plan));
      };
    const initialProviders = yield* options.secretProviders;
    const initialPlans = references.map((reference) => planFor(initialProviders, reference));
    if (!references.some(isMissingFor(initialPlans)))
      return answer(references, initialPlans, readOptions?.onGuard);

    return yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const providers = yield* options.secretProviders;
        const plans = references.map((reference) => planFor(providers, reference));
        const isMissing = isMissingFor(plans);
        const wanted = new Map<
          string,
          {
            readonly plan: ReadablePlan;
            readonly byReference: Map<string, SecretReference>;
          }
        >();
        references.forEach((reference, index) => {
          const plan = plans[index];
          if (plan === undefined || !isMissing(reference, index)) return;
          const group = wanted.get(reference.provider) ?? { plan, byReference: new Map() };
          group.byReference.set(reference.reference, reference);
          wanted.set(reference.provider, group);
        });
        const answered = new Map<string, string | undefined>();
        for (const { plan, byReference } of wanted.values()) {
          const values =
            options.isAvailable?.(plan.driver.kind) === false
              ? []
              : yield* plan.driver.read(plan.config, [...byReference.keys()]);
          [...byReference.values()].forEach((reference, index) => {
            const value =
              options.isAvailable?.(plan.driver.kind) === false ? undefined : values[index];
            const readable = value !== undefined && value.trim() !== "";
            answered.set(cacheKey(reference), value);
            if (!fresh || readable || !isCached(reference, plan)) {
              const key = cacheKey(reference);
              const previous = cache.get(key);
              if (previous?.config === plan.configKey && previous.value === value) return;
              evict(key);
              cache.set(key, { config: plan.configKey, value });
            }
          });
        }
        return fresh
          ? references.map((reference) => answered.get(cacheKey(reference)))
          : answer(references, plans, readOptions?.onGuard);
      }),
    );
  }, Effect.provideContext(context));

  const invalidate: SecretResolver["Service"]["invalidate"] = (references) =>
    semaphore.withPermits(1)(
      Effect.sync(() => {
        if (references === undefined) {
          for (const key of cache.keys()) evict(key);
        } else {
          for (const reference of references) evict(cacheKey(reference));
        }
      }),
    );

  const label: SecretResolver["Service"]["label"] = (provider) =>
    options.secretProviders.pipe(
      Effect.map(
        (providers) =>
          (Object.hasOwn(providers, provider) ? providers[provider]?.label.trim() : undefined) ||
          provider,
      ),
    );

  return SecretResolver.of({ read, invalidate, label });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretResolver, make(options));
