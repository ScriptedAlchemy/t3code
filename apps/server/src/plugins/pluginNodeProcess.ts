import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** SEA uses a subcommand to run an on-disk script using the Node runtime in the executable. */
export const resolvePluginNodeProcess = Effect.fn("resolvePluginNodeProcess")(function* () {
  const command = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  return { command, args: isExecutable ? ["__plugin-node-script"] : ["--"] };
});
