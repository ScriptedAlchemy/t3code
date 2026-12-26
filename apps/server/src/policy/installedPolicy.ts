import * as NodeModule from "node:module";

import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  layerWindowsRegistry,
  managedPolicyPath,
  readManagedPolicy,
  readManagedPolicyFile,
  resolveRemotePolicy,
} from "@t3tools/shared/managedPolicyFile";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";

import { telemetryChannel } from "../config.ts";

const requireForFfi = NodeModule.createRequire(import.meta.url);

/** The administrator's policy as written, before anything decides whether it can be enforced. */
export const readInstalledPolicy = Effect.fn("ManagedPolicy.readInstalled")(
  function* (
    knownDrivers: ReadonlyArray<string>,
    checkRemote?: Parameters<typeof readManagedPolicy>[2],
  ) {
    // Source builds may read a policy from elsewhere so it can be tried without root. Release
    // builds never do: any override a user can set is a way around the policy.
    const devPath =
      telemetryChannel === "dev"
        ? yield* Config.option(Config.String("T3CODE_DEV_MANAGED_POLICY_PATH")).pipe(
            Effect.orElseSucceed(() => Option.none<string>()),
          )
        : Option.none<string>();
    if (Option.isSome(devPath)) {
      const written = yield* readManagedPolicyFile(devPath.value);
      if (written === undefined) return { path: devPath.value, document: undefined };
      const { source, document } = yield* resolveRemotePolicy(
        { source: devPath.value, document: written },
        checkRemote,
        false,
      );
      return { path: source, document };
    }
    const platform = yield* HostProcess.Platform;
    const found = yield* readManagedPolicy(platform, knownDrivers, checkRemote);
    const document: ManagedPolicyDocument | undefined = found?.document;
    return { path: found?.source ?? managedPolicyPath(platform), document };
  },
  Effect.provide([
    layerWindowsRegistry(async () => requireForFfi("ffi-rs") as typeof import("ffi-rs")),
    FetchHttpClient.layer,
  ]),
);
