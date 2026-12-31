import {
  readProviderInstallation,
  readProviderPin,
  type ProviderInstallation,
} from "@t3tools/plugin-api/installation";
import { readProviderSources, withoutProviderPlugins } from "@t3tools/plugin-api/provider-sources";
import { ProviderPluginSelection, contributedDriverKinds } from "@t3tools/plugin-api/release";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { hasLaunchPin } from "./launchSelection.ts";
import * as ServerConfig from "../config.ts";
import {
  type AccountRequest,
  holdUnapprovedProviders,
  rememberAccounts,
} from "./providerAccounts.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";

export class ProviderPluginSource extends Context.Service<
  ProviderPluginSource,
  {
    readonly selection: ProviderPluginSelection | undefined;
    /** What may run and what a page is offered. Plugins that wait for the user are left out. */
    readonly installation: ProviderInstallation | undefined;
    readonly waiting: ReadonlyArray<AccountRequest>;
    /** Run it after an account may have been added while these plugins run. */
    readonly rememberAccounts: Effect.Effect<void>;
  }
>()("t3/plugins/ProviderPluginSource") {}

const decodePilot = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const pilotSource = Effect.fn("ProviderPluginSource.pilot")(function* (value?: string) {
  const configured = value?.trim();
  const selection = configured
    ? yield* decodePilot(configured).pipe(
        Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })),
      )
    : undefined;
  return { selection, installation: undefined, waiting: [], rememberAccounts: Effect.void };
});

export const current = Effect.gen(function* () {
  const source = yield* Effect.serviceOption(ProviderPluginSource);
  if (Option.isSome(source)) return source.value;
  const environment = yield* HostProcess.Environment;
  return yield* pilotSource(environment.T3CODE_PROVIDER_PLUGINS);
});

export const driverKinds = current.pipe(
  Effect.map(({ selection }) => (selection ? contributedDriverKinds(selection) : [])),
);

export const layer = Layer.effect(
  ProviderPluginSource,
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const pilot = environment.T3CODE_PROVIDER_PLUGINS;
    if (pilot !== undefined) return yield* pilotSource(pilot);
    const { stateDir, providerActivation, packagedPluginDefaults, heldProviderPlugins } =
      yield* ServerConfig.ServerConfig;
    const pointer = hasLaunchPin(providerActivation)
      ? providerActivation
      : yield* readProviderPin(stateDir).pipe(Effect.orElseSucceed(() => "unreadable" as const));
    const installation = yield* readProviderInstallation(
      stateDir,
      pointer,
      packagedPluginDefaults,
    ).pipe(Effect.mapError((cause) => new ProviderPluginError({ stage: "selection", cause })));
    for (const unavailable of installation?.unavailable ?? []) {
      yield* Effect.logWarning("Selected provider plugin is unavailable.", unavailable);
    }
    // The app's own packaged plugins are not the user's installs.
    if (!installation || pointer === "none")
      return {
        selection: installation?.selection,
        installation,
        waiting: [],
        rememberAccounts: Effect.void,
      };
    const started = {
      pointer: pointer === "unreadable" ? undefined : pointer,
      plugins: installation.selection.plugins,
    };
    const waiting = yield* holdUnapprovedProviders(stateDir, started, heldProviderPlugins);
    for (const { pluginId, source, allowed } of waiting) {
      yield* Effect.logWarning(
        allowed
          ? "Provider plugin was allowed and starts when the desktop app restarts"
          : "Provider plugin waits for permission to use saved accounts",
        { pluginId, source: source.key },
      );
    }
    const held = new Set(waiting.map(({ pluginId }) => pluginId));
    const running = started.plugins.filter(
      ({ enabled, release }) => enabled && !held.has(release.pluginId),
    );
    const keys = new Map(
      [...(yield* readProviderSources(stateDir, { ...started, plugins: running }))].map(
        ([pluginId, { key }]) => [pluginId, key],
      ),
    );
    const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    return {
      selection: installation.selection,
      installation: withoutProviderPlugins(installation, held),
      waiting,
      rememberAccounts: rememberAccounts(stateDir, { plugins: running }, keys).pipe(
        Effect.catch((error) =>
          // The next start then asks about an account it does not know.
          Effect.logWarning("Cannot note which accounts were added.", { cause: error }),
        ),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provide(files),
      ),
    };
  }),
);
