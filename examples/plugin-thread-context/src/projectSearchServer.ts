import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureProjectWorker } from "@t3tools/plugin-api/feature-project-workers";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";

import {
  ProjectIndex,
  projectIndexCollection,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
} from "./projectSearchMetadata.ts";

const collection = projectIndexCollection.localId;

export const featurePlugin = {
  ...projectWorkerIdentity,
  target: "node",
  projectWorkers: [
    {
      declaration: projectWorkerDeclaration,
      run: Effect.gen(function* () {
        const { project } = yield* FeatureProjectWorker;
        const writer = yield* FeatureProjectStorageWriter;
        const reader = yield* FeatureProjectStorage;
        const keys = project.title.split(" ");
        const prior = yield* reader.read(collection, "entries");
        if (!prior.record) {
          yield* writer.commit(collection, {
            mutationId: "index-title",
            expectedRevision: prior.revision,
            changes: [{ type: "put", key: "entries", value: { keys } }],
          });
        }
        yield* Effect.never;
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
