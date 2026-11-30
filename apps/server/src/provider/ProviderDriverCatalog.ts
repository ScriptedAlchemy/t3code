import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import type { GrokDriver } from "@t3tools/provider-grok/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  loadProviderPlugins,
  ProviderPluginError,
  type ProviderRemoteLoader,
} from "../plugins/providerPlugins.ts";
import { reserveProviderOwnership } from "../plugins/providerOwnership.ts";

import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "./builtInDrivers.ts";

class FederatedProviderError extends Schema.TaggedError<FederatedProviderError>()(
  "FederatedProviderError",
  {
    stage: Schema.Literals(["configuration", "load", "exports"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The configured Grok remote failed during ${this.stage}.`;
  }
}

const Callable = Schema.declare(Predicate.isFunction);
const RemoteModule = Schema.Struct({
  GrokDriver: Schema.Struct({
    driverKind: Schema.Literal("grok"),
    metadata: Schema.Struct({
      displayName: Schema.NonEmptyString,
      snapshotOmitsDisplayName: Schema.optional(Schema.Boolean),
      supportsMultipleInstances: Schema.optional(Schema.Boolean),
      hasDefaultInstance: Schema.optional(Schema.Boolean),
    }),
    configSchema: Schema.declare<Schema.Top>(Schema.isSchema),
    defaultConfig: Callable,
    create: Callable,
    usage: Schema.Struct({
      kind: Schema.Literal("transcripts"),
      provider: Schema.Literal("grok"),
      directories: Callable,
      format: Schema.Struct({
        selectFields: Schema.Record(Schema.String, Schema.Unknown),
        usageMarkers: Schema.NonEmptyArray(Schema.String),
        parseLine: Callable,
        parseProjected: Callable,
      }),
    }),
  }),
});
const decodeRemoteModule = Schema.decodeUnknownSync(RemoteModule);
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));

export class ProviderDriverCatalog extends Context.Reference<{
  readonly drivers: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>>;
  readonly usageDrivers: ReadonlyArray<
    AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
  >;
  readonly providerPlugins?: ReadonlyArray<ServerProviderPlugin>;
}>("t3/provider/ProviderDriverCatalog", {
  defaultValue: () => ({ drivers: BUILT_IN_DRIVERS, usageDrivers: BUILT_IN_USAGE_DRIVERS }),
}) {}

export function replaceGrokDriver(
  catalog: typeof ProviderDriverCatalog.Service,
  replacement: typeof GrokDriver | undefined,
): typeof ProviderDriverCatalog.Service {
  const replace = <Driver extends { readonly driverKind: string }>(
    drivers: ReadonlyArray<Driver>,
    selected: Driver | undefined,
  ): ReadonlyArray<Driver> => {
    const seen = new Set<string>();
    const next: Array<Driver> = [];
    for (const driver of drivers) {
      if (seen.has(driver.driverKind)) throw new Error("Duplicate provider driver identifier.");
      seen.add(driver.driverKind);
      if (driver.driverKind !== "grok") next.push(driver);
      else if (selected !== undefined) next.push(selected);
    }
    return next;
  };
  return {
    drivers: replace(catalog.drivers, replacement),
    usageDrivers: replace(catalog.usageDrivers, replacement),
  };
}

async function loadRemoteGrok(entry: string): Promise<unknown> {
  const [{ createInstance }, { providerNodeShares }] = await Promise.all([
    import("@module-federation/runtime"),
    import("../plugins/providerShares.ts"),
  ]);
  const federation = createInstance({
    name: "t3_provider_host",
    remotes: [{ name: "t3_grok_node", entry }],
    shared: providerNodeShares,
    shareStrategy: "loaded-first",
  });
  return federation.loadRemote("t3_grok_node/provider");
}

const load = Effect.fn("ProviderDriverCatalog.load")(function* (
  entry: string,
  loadRemote: (entry: string) => Promise<unknown>,
) {
  yield* Effect.try({
    try: () => {
      const url = new URL(entry);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("The remote entry must be an HTTP or HTTPS URL.");
      }
    },
    catch: (cause) => new FederatedProviderError({ stage: "configuration", cause }),
  });
  const remote = yield* Effect.tryPromise({
    try: () => loadRemote(entry),
    catch: (cause) => new FederatedProviderError({ stage: "load", cause }),
  });
  return yield* Effect.try({
    try: () => {
      decodeRemoteModule(remote);
      // The coordinated artifact uses the existing driver ABI; keep its original object and methods.
      const { GrokDriver: driver } = remote as { GrokDriver: typeof GrokDriver };
      // oxlint-disable-next-line t3code/no-inline-schema-compile -- This schema arrives from the remote and is compiled once during startup validation.
      return Schema.decodeEffect(driver.configSchema)(driver.defaultConfig()).pipe(
        Effect.mapError((cause) => new FederatedProviderError({ stage: "exports", cause })),
        Effect.as(replaceGrokDriver(ProviderDriverCatalog.defaultValue(), driver)),
      );
    },
    catch: (cause) => new FederatedProviderError({ stage: "exports", cause }),
  }).pipe(Effect.flatten);
}, Effect.timeout("10 seconds"));

export const layerFromRemote = (
  entry: string,
  loadRemote: (entry: string) => Promise<unknown> = loadRemoteGrok,
) =>
  Layer.effect(
    ProviderDriverCatalog,
    load(entry, loadRemote).pipe(
      Effect.tap(() => Effect.logInfo("Loaded federated Grok provider")),
      Effect.catch((error) =>
        Effect.logWarning("Configured Grok remote is unavailable; bundled Grok will not be used", {
          stage: error._tag === "FederatedProviderError" ? error.stage : "timeout",
        }).pipe(Effect.as(replaceGrokDriver(ProviderDriverCatalog.defaultValue(), undefined))),
      ),
    ),
  );

export const layerFromSelection = (
  selection: ProviderPluginSelection,
  loadRemote?: ProviderRemoteLoader,
) => Layer.effect(ProviderDriverCatalog, loadProviderPlugins(selection, loadRemote));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const entry = environment.T3CODE_GROK_NODE_REMOTE?.trim();
    const configured = environment.T3CODE_PROVIDER_PLUGINS?.trim();
    if (configured) {
      if (entry) {
        return yield* new ProviderPluginError({
          stage: "selection",
          cause: new Error("Select either provider plugins or the legacy Grok pilot."),
        });
      }
      const selection = yield* decodeSelection(configured).pipe(
        Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })),
      );
      const owners = yield* reserveProviderOwnership(selection);
      return Layer.effect(ProviderDriverCatalog, loadProviderPlugins(selection, undefined, owners));
    }
    // A newer host must not adopt an account ID reserved by an absent plugin.
    yield* reserveProviderOwnership({ format: 1, plugins: [] });
    return entry
      ? layerFromRemote(entry)
      : Layer.succeed(ProviderDriverCatalog, ProviderDriverCatalog.defaultValue());
  }),
);
