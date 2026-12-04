#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

export const stageComposerFederation = Effect.fn("stageComposerFederation")(function* (
  names: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const destinationRoot = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(destinationRoot, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: destinationRoot,
    prefix: ".composer-stage-",
  });
  for (const name of names) {
    const source = path.join(root, `packages/plugin-${name}/dist/federation/web`);
    yield* fs.stat(path.join(source, "mf-manifest.json"));
    yield* fs.copy(source, path.join(temporary, name));
  }
  for (const name of names) {
    const destination = path.join(destinationRoot, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(path.join(temporary, name), destination);
  }
  yield* Console.log("Staged federated UI artifacts under the application's asset origin.");
}, Effect.scoped);

const command = Command.make(
  "stage-composer-federation",
  {
    prLens: Flag.Boolean("pr-lens").pipe(
      Flag.withDescription("Stage the PR Lens plugin."),
      Flag.withDefault(false),
    ),
    reviewQueue: Flag.Boolean("review-queue").pipe(
      Flag.withDescription("Stage only the review queue fixture."),
      Flag.withDefault(false),
    ),
  },
  ({ reviewQueue, prLens }) =>
    stageComposerFederation(
      reviewQueue || prLens
        ? [...(reviewQueue ? ["review-queue"] : []), ...(prLens ? ["pr-lens"] : [])]
        : ["composer-layout", "draft-action", "browser-action", "follow", "host-context"],
    ),
).pipe(Command.withDescription("Stage the independently built web UI integration fixtures."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
