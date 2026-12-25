import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureProjectWorkerResources } from "@t3tools/plugin-api/feature-project-workers";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ProjectIndex,
  projectIndexCollection,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
} from "./projectSearchMetadata.ts";

const collection = projectIndexCollection.localId;
const decodeFrame = Schema.decodeUnknownEffect(ProjectIndex);
const target = Schema.decodeUnknownSync(
  Schema.Struct({
    platform: Schema.Literals(["linux", "darwin", "win32"]),
    architecture: Schema.Literals(["x64", "arm64"]),
  }),
)({
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The host compares this declaration at load, before any Effect runs.
  platform: process.platform,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The host compares this declaration at load, before any Effect runs.
  architecture: process.arch,
});

export const featurePlugin = {
  ...projectWorkerIdentity,
  target: "node",
  projectWorkers: [
    {
      declaration: projectWorkerDeclaration(target),
      run: Effect.gen(function* () {
        const resources = yield* FeatureProjectWorkerResources;
        const writer = yield* FeatureProjectStorageWriter;
        const reader = yield* FeatureProjectStorage;
        yield* resources.open("indexer", null).pipe(
          Stream.mapEffect((frame) => decodeFrame(frame)),
          Stream.runForEach(
            Effect.fn("ProjectSearchFixture.commitIndex")(function* (value) {
              const { revision } = yield* reader.read(collection, "entries");
              yield* writer.commit(collection, {
                mutationId: `${revision}:${value.sha256}`,
                expectedRevision: revision,
                changes: [{ type: "put", key: "entries", value }],
              });
            }),
          ),
        );
      }),
    },
  ],
  projectStorage: [{ declaration: projectIndexCollection, schema: ProjectIndex, migrations: [] }],
  activate: Effect.succeed([
    implementFeatureOperation(
      projectIndexRead,
      Effect.fn("ProjectSearchFixture.read")(function* () {
        const reader = yield* FeatureProjectStorage;
        return yield* reader.read(collection, "entries");
      }),
    ),
  ]),
} satisfies ServerFeaturePlugin;
