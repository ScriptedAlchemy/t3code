import * as Layer from "effect/Layer";

import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../src/workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

/** The server's checkout byte reads for scripts that run project workers without the server. */
export const layerCheckoutBytes = FeatureHostLayers.layerCheckoutBytes.pipe(
  Layer.provide(WorkspaceFileSystem.layer),
  Layer.provide(Layer.merge(WorkspaceEntries.layer, KnownWorkspaces.layer)),
  Layer.provide(
    Layer.mergeAll(
      WorkspacePaths.layer,
      ProjectStore.layer,
      GitVcsDriver.layer,
      ServerSettings.layerTest(),
    ),
  ),
);
