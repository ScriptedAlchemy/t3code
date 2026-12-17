import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Console from "effect/Console";
import * as Command from "effect/cli/Command";
import type { UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import { followRelease } from "@t3tools/plugin-follow/release";

export const followPluginSelection = (): UiPluginSelection => ({
  format: 1,
  plugins: [{ enabled: true, release: followRelease() }],
});

const command = Command.make("follow-plugin-smoke-selection", {}, () =>
  Console.log(JSON.stringify(followPluginSelection())),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
