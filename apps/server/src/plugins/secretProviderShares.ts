// oxlint-disable-next-line eslint/no-restricted-imports -- Hosts share the package root with plugins.
import * as Contracts from "@t3tools/contracts";
import * as SecretRelease from "@t3tools/plugin-api/secret-provider-release";
import {
  makeSecretProviderHostShares,
  secretProviderNodeShareKeys,
} from "@t3tools/plugin-api/secret-provider-sharing";
import * as SnapshotProbe from "@t3tools/provider-core/server/snapshotProbe";
import * as SecretDefinition from "@t3tools/secret-provider-core/shared/definition";
import * as SecretDriver from "@t3tools/secret-provider-core/server/driver";
import * as Shell from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const modules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/secret-provider-release": SecretRelease,
  "@t3tools/provider-core/server/snapshotProbe": SnapshotProbe,
  "@t3tools/secret-provider-core/shared/definition": SecretDefinition,
  "@t3tools/secret-provider-core/server/driver": SecretDriver,
  "@t3tools/shared/shell": Shell,
  "effect/Context": Context,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
  "effect/Scope": Scope,
  "effect/Stream": Stream,
  "effect/Option": Option,
  "effect/Duration": Duration,
  "effect/FileSystem": FileSystem,
  "effect/crypto/SecureRandom": SecureRandom,
  "effect/process/ChildProcess": ChildProcess,
  "effect/process/ChildProcessSpawner": ChildProcessSpawner,
} satisfies Record<(typeof secretProviderNodeShareKeys)[number], object>;

export const secretProviderNodeShares = makeSecretProviderHostShares(modules);
