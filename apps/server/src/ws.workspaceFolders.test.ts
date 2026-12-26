import { assert, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { listWorkspaceFolders } from "./ws.ts";

it.effect("lists the folders plugins were refused with a project's repositories", () =>
  Effect.gen(function* () {
    const refused = ProjectId.make("project:refused");
    const list = (projectId: ProjectId) =>
      listWorkspaceFolders(
        { projectId },
        { list: () => Effect.succeed({ folders: [] }) },
        { refusedFolders: (id) => Effect.succeed(id === refused ? ["/work/moved"] : []) },
      );
    assert.deepEqual(yield* list(refused), {
      folders: [],
      pluginRefusedFolders: ["/work/moved"],
    });
    assert.deepEqual(yield* list(ProjectId.make("project:healthy")), { folders: [] });
  }),
);
