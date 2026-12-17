import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import { reviewQueueRelease } from "@t3tools/plugin-review-queue/release";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";

const command = Command.make("review-queue-selection", {}, () => {
  const selection: UiPluginSelection = {
    format: 1,
    plugins: [{ enabled: true, release: reviewQueueRelease() }],
  };
  return Console.log(JSON.stringify(selection));
});

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
