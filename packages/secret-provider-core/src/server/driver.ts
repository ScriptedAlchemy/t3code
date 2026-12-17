import type {
  SecretProviderKind,
  SecretProviderStatus,
  SecretProviderUnlockResult,
} from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { ChildProcessSpawner } from "effect/process";

import type { SecretProviderDefinition } from "../shared/definition.ts";

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SecretProviderDriverServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom;

export interface SecretProviderDriver {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition;
  /**
   * Values in input order; `undefined` marks a reference that could not be read. `config` has
   * decoded with the definition's `configSchema` and every reference passed its `isReference`.
   */
  readonly read: (
    config: unknown,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly status?: (
    config: unknown,
  ) => Effect.Effect<SecretProviderStatus, never, SecretProviderDriverServices>;
  readonly unlock?: (
    config: unknown,
  ) => Effect.Effect<SecretProviderUnlockResult, never, SecretProviderDriverServices>;
  /** Only the approved-use broker may select this path after explicit native-prompt consent. */
  readonly readWithInteraction?: (
    config: unknown,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
}

export const defineSecretProviderDriver = <Config>(driver: {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition<Config>;
  readonly read: (
    config: Config,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly status?: (
    config: Config,
  ) => Effect.Effect<SecretProviderStatus, never, SecretProviderDriverServices>;
  readonly unlock?: (
    config: Config,
  ) => Effect.Effect<SecretProviderUnlockResult, never, SecretProviderDriverServices>;
  readonly readWithInteraction?: (
    config: Config,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
}): SecretProviderDriver => {
  const isConfig = Schema.is(driver.definition.configSchema);
  const status = driver.status;
  const unlock = driver.unlock;
  const readWithInteraction = driver.readWithInteraction;
  return {
    kind: driver.kind,
    definition: driver.definition,
    read: (config, references) =>
      isConfig(config)
        ? driver.read(config, references)
        : Effect.succeed(references.map(() => undefined)),
    ...(status === undefined
      ? {}
      : {
          status: (config: unknown) =>
            isConfig(config)
              ? status(config)
              : Effect.succeed({ status: "unavailable", reason: "configuration" } as const),
        }),
    ...(unlock === undefined
      ? {}
      : {
          unlock: (config: unknown) =>
            isConfig(config)
              ? unlock(config)
              : Effect.succeed({ status: "unavailable", reason: "configuration" } as const),
        }),
    ...(readWithInteraction === undefined
      ? {}
      : {
          readWithInteraction: (config: unknown, references: ReadonlyArray<string>) =>
            isConfig(config)
              ? readWithInteraction(config, references)
              : Effect.succeed(references.map(() => undefined)),
        }),
  };
};
