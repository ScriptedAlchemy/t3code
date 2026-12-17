import {
  ProviderPreparationDeclaration,
  ProviderPreparationPatch,
  type ProviderPreparationImplementation,
} from "@t3tools/plugin-api/provider-preparation";
import type { ProviderPluginIdentity, ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type {
  AnyProviderDriver,
  ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import type { ProviderDriverKind, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { providerSecretFieldsOf } from "../settingsSecrets.ts";
import { canonicalJson } from "./DomainPlanner.ts";

const Preparation = Schema.Struct({
  declaration: ProviderPreparationDeclaration,
  prepare: Schema.declare(Predicate.isFunction),
});
const decodePreparations = Schema.decodeUnknownSync(Schema.Array(Preparation));
const equivalentDeclaration = Schema.toEquivalence(ProviderPreparationDeclaration);
const decodePatch = Schema.decodeUnknownEffect(ProviderPreparationPatch);
const decodeConfig = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));
const decodeRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

export function validateProviderPreparations(input: unknown, release: ProviderPluginRelease): void {
  const implementations = decodePreparations(input ?? []);
  const declarations = release.preparations ?? [];
  if (implementations.length !== declarations.length)
    throw new Error("A provider plugin exported a different preparation catalog.");
  const seen = new Set<string>();
  for (const implementation of implementations) {
    const declaration = declarations.find(
      ({ localId }) => localId === implementation.declaration.localId,
    );
    if (
      declaration === undefined ||
      seen.has(declaration.localId) ||
      !equivalentDeclaration(declaration, implementation.declaration)
    )
      throw new Error("A provider plugin exported an undeclared preparation.");
    seen.add(declaration.localId);
  }
}

export interface ProviderPreparationBinding<R> extends ProviderPluginIdentity {
  readonly declaration: ProviderPreparationDeclaration;
  readonly implementation: ProviderPreparationImplementation<R> | undefined;
}

export interface PreparedProviderInputs {
  readonly selected: (driverKind: ProviderDriverKind) => boolean;
  readonly get: (
    driverKind: ProviderDriverKind,
    instanceId: ProviderInstanceId,
  ) => ProviderDriverCreateInput<unknown> | undefined;
  readonly fingerprint: (
    driverKind: ProviderDriverKind,
    instanceId: ProviderInstanceId,
  ) => string | undefined;
}

export function createPreparedProviderInputs(driverKinds: ReadonlySet<ProviderDriverKind>) {
  const live = new Map<
    string,
    { readonly input: ProviderDriverCreateInput<unknown>; readonly fingerprint: string }
  >();
  const key = (driverKind: ProviderDriverKind, instanceId: ProviderInstanceId) =>
    JSON.stringify([driverKind, instanceId]);
  return {
    selected: (driverKind: ProviderDriverKind) => driverKinds.has(driverKind),
    get: (driverKind: ProviderDriverKind, instanceId: ProviderInstanceId) =>
      live.get(key(driverKind, instanceId))?.input,
    fingerprint: (driverKind: ProviderDriverKind, instanceId: ProviderInstanceId) =>
      live.get(key(driverKind, instanceId))?.fingerprint,
    publish: (
      driverKind: ProviderDriverKind,
      input: ProviderDriverCreateInput<unknown>,
      fingerprint: string,
    ) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const entry = { input, fingerprint };
          live.set(key(driverKind, input.instanceId), entry);
          return entry;
        }),
        (entry) =>
          Effect.sync(() => {
            const id = key(driverKind, input.instanceId);
            if (live.get(id) === entry) live.delete(id);
          }),
      ).pipe(Effect.asVoid),
  };
}

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function withProviderPreparations<R, UsageR>(
  driver: AnyProviderDriver<R, UsageR>,
  bindings: ReadonlyArray<ProviderPreparationBinding<R>>,
  inputs?: ReturnType<typeof createPreparedProviderInputs>,
): AnyProviderDriver<R | Digest.Digest, UsageR> {
  const selected = bindings
    .filter(({ declaration }) => declaration.driverKinds.includes(driver.driverKind))
    .toSorted(
      (left, right) =>
        left.declaration.order - right.declaration.order ||
        compareText(left.pluginId, right.pluginId) ||
        compareText(left.declaration.localId, right.declaration.localId),
    );
  if (selected.length === 0) return driver;
  const secretFields = new Set(providerSecretFieldsOf(driver.configSchema));
  // Compile the independently supplied driver codec once, when the catalog is loaded.
  const decodeDriverConfig = Schema.decodeUnknownEffect(Schema.toType(driver.configSchema));
  const encodeDriverConfig = Schema.encodeEffect(driver.configSchema);
  return {
    ...driver,
    create: Effect.fn("ProviderPreparation.create")(function* (input) {
      if (!input.enabled) return yield* driver.create(input);
      const fail = (cause: unknown) =>
        new ProviderDriverError({
          driver: driver.driverKind,
          instanceId: input.instanceId,
          detail: "The selected provider preparation is unavailable or incompatible.",
          cause,
        });
      const prepared = yield* Effect.gen(function* () {
        const windows = (yield* HostProcess.Platform) === "win32";
        const environmentName = (name: string) => (windows ? name.toUpperCase() : name);
        let config = input.config;
        let environment = input.environment;
        const identities: Array<ReadonlyArray<string>> = [];
        for (const binding of selected) {
          const { declaration, implementation } = binding;
          const declaredEnvironment = new Set(declaration.environmentNames.map(environmentName));
          if (implementation === undefined)
            return yield* Effect.fail("The selected preparation could not be loaded.");
          const record = yield* decodeRecord(config);
          const visibleConfig = yield* decodeConfig(
            Object.fromEntries(
              Object.entries(record).filter(
                ([field, value]) =>
                  value !== undefined &&
                  declaration.configFields.includes(field) &&
                  !secretFields.has(field),
              ),
            ),
          );
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Independently loaded failures are normalized to ProviderDriverError at this boundary.
          const patch = yield* implementation
            .prepare({
              driverKind: driver.driverKind,
              instanceId: input.instanceId,
              config: structuredClone(visibleConfig),
              environment: environment
                .filter(
                  (variable) =>
                    !variable.sensitive && declaredEnvironment.has(environmentName(variable.name)),
                )
                .map(({ name, value }) => ({ name, value })),
            })
            .pipe(Effect.mapError(fail), Effect.flatMap(decodePatch), Effect.timeout("10 seconds"));
          if (
            Object.keys(patch.config).some(
              (field) =>
                !declaration.configFields.includes(field) ||
                secretFields.has(field) ||
                ["enabled", "__proto__", "prototype", "constructor"].includes(field),
            ) ||
            patch.environment.some(
              (variable) =>
                !declaredEnvironment.has(environmentName(variable.name)) ||
                environment.some(
                  (existing) =>
                    environmentName(existing.name) === environmentName(variable.name) &&
                    existing.sensitive,
                ),
            ) ||
            new Set(patch.environment.map(({ name }) => environmentName(name))).size !==
              patch.environment.length
          )
            return yield* Effect.fail("Provider preparation exceeded its declared fields.");
          config = yield* decodeDriverConfig({ ...record, ...patch.config });
          const replacedNames = new Set(patch.environment.map(({ name }) => environmentName(name)));
          environment = [
            ...environment.filter(({ name }) => !replacedNames.has(environmentName(name))),
            ...patch.environment,
          ];
          identities.push([
            binding.pluginId,
            binding.releaseId,
            declaration.localId,
            patch.continuationKey,
          ]);
        }
        const digest = yield* Digest.Digest;
        const encodedConfig = yield* encodeDriverConfig(config);
        const fingerprint = yield* digest
          .digest(
            Digest.sha256,
            new TextEncoder().encode(
              canonicalJson({ identities, config: encodedConfig, environment }),
            ),
          )
          .pipe(Effect.map(Hex.encode));
        return { input: { ...input, config, environment }, fingerprint };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.fail(fail(cause)),
        ),
      );
      const instance = yield* driver.create(prepared.input);
      if (inputs !== undefined)
        yield* inputs.publish(driver.driverKind, prepared.input, prepared.fingerprint);
      const continuationKey = `${instance.continuationIdentity.continuationKey}:preparation:${prepared.fingerprint}`;
      const restamp = <S extends ServerProvider>(snapshot: S): S => ({
        ...snapshot,
        continuation: { groupKey: continuationKey },
      });
      const { snapshot, snapshotForCwd } = instance;
      return {
        ...instance,
        continuationIdentity: {
          ...instance.continuationIdentity,
          continuationKey,
        },
        snapshot: {
          ...snapshot,
          getSnapshot: snapshot.getSnapshot.pipe(Effect.map(restamp)),
          refresh: snapshot.refresh.pipe(Effect.map(restamp)),
          streamChanges: snapshot.streamChanges.pipe(Stream.map(restamp)),
        },
        ...(snapshotForCwd === undefined
          ? {}
          : { snapshotForCwd: (cwd: string) => snapshotForCwd(cwd).pipe(Effect.map(restamp)) }),
      };
    }),
  };
}
