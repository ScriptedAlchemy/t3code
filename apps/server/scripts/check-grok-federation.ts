#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createInstance } from "@module-federation/runtime";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { grokNodeShares } from "@t3tools/provider-grok/federation/nodeShares";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class GrokFederationCheckError extends Schema.TaggedError<GrokFederationCheckError>()(
  "GrokFederationCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const testHostLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("The federation check must not call a provider API.")),
    ),
  ),
);

export const checkGrokFederation = Effect.fn("checkGrokFederation")(function* (entry: string) {
  const observedExports = new Map<string, unknown>();
  const shared = Object.fromEntries(
    Object.entries(grokNodeShares).map(
      ([key, share]) =>
        [
          key,
          {
            ...share,
            lib: () =>
              new Proxy(share.lib(), {
                get(target, property, receiver) {
                  const value = Reflect.get(target, property, receiver);
                  if (
                    (key === "effect/Effect" && property === "fn") ||
                    (key === "@t3tools/provider-core/server/ProviderHost" &&
                      property === "ProviderHost")
                  ) {
                    observedExports.set(key, value);
                  }
                  return value;
                },
              }),
          },
        ] as const,
    ),
  );
  const federation = createInstance({
    name: "t3_grok_artifact_check",
    remotes: [{ name: "t3_grok_node", entry }],
    shared,
    shareStrategy: "loaded-first",
  });
  const remote = yield* Effect.tryPromise({
    try: () =>
      federation.loadRemote<typeof import("@t3tools/provider-grok/server")>(
        "t3_grok_node/provider",
      ),
    catch: (cause) => new GrokFederationCheckError({ detail: "Remote load failed.", cause }),
  }).pipe(Effect.timeout("10 seconds"));
  if (remote?.GrokDriver?.driverKind !== "grok") {
    return yield* new GrokFederationCheckError({
      detail: "The artifact did not export GrokDriver.",
    });
  }
  const { GrokDriver } = remote;
  // oxlint-disable-next-line t3code/no-inline-schema-compile -- This schema arrives from the remote and is compiled once after loading.
  const config = yield* Schema.decodeEffect(GrokDriver.configSchema)(GrokDriver.defaultConfig());
  const host = yield* ProviderHost.ProviderHost;
  const hostReached = new Error("Federated Grok reached the host's ProviderHost service.");
  const outcome = yield* GrokDriver.create({
    instanceId: ProviderInstanceId.make("grok-federation-check"),
    displayName: "Federation check",
    enabled: false,
    environment: [],
    config,
  }).pipe(
    Effect.provideService(
      ProviderHost.ProviderHost,
      new Proxy(host, {
        get(target, property, receiver) {
          if (property === "paths") throw hostReached;
          return Reflect.get(target, property, receiver);
        },
      }),
    ),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("The federation check must not spawn a CLI.")),
    ),
    Effect.exit,
  );
  if (!Exit.isFailure(outcome) || Cause.squash(outcome.cause) !== hostReached) {
    return yield* new GrokFederationCheckError({
      detail: "The driver did not resolve the host service.",
    });
  }
  if (
    observedExports.get("effect/Effect") !== Effect.fn ||
    observedExports.get("@t3tools/provider-core/server/ProviderHost") !== ProviderHost.ProviderHost
  ) {
    return yield* new GrokFederationCheckError({
      detail: "The artifact used different host module identities.",
    });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executableDirectory = path.join(host.paths.baseDir, "executables");
  yield* fileSystem.makeDirectory(executableDirectory);
  const extension = platform === "win32" ? ".cmd" : "";
  for (const name of ["grok", "npm"]) {
    const executable = path.join(executableDirectory, name + extension);
    yield* fileSystem.writeFileString(executable, "");
    yield* fileSystem.chmod(executable, 0o755);
  }
  const maintenance = yield* Effect.gen(function* () {
    const instance = yield* GrokDriver.create({
      instanceId: ProviderInstanceId.make("grok-federation-maintenance-check"),
      displayName: "Federation maintenance check",
      enabled: false,
      environment: [],
      config: { ...config, binaryPath: path.join(executableDirectory, "grok" + extension) },
    });
    return yield* instance.snapshot.resolveMaintenance({ fresh: true });
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      HOME: host.paths.baseDir,
      PATH: executableDirectory,
      PATHEXT: ".CMD",
    }),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("The federation check must not spawn a CLI.")),
    ),
    Effect.scoped,
  );
  if (!maintenance.latestVersionCacheKey?.startsWith("configured-npm\0")) {
    return yield* new GrokFederationCheckError({
      detail: "The federated driver did not construct its Node-backed maintenance lookup.",
    });
  }
  yield* Console.log(
    "Federated Grok loaded with host module identities and resolved maintenance using Node built-ins.",
  );
});

const command = Command.make(
  "check-grok-federation",
  {
    entry: Flag.String("entry").pipe(
      Flag.withDescription("HTTP(S) URL of the built Node mf-manifest.json."),
    ),
  },
  ({ entry }) => checkGrokFederation(entry).pipe(Effect.scoped, Effect.provide(testHostLayer)),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
