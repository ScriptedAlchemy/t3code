import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { holdsServerInternalPaths } from "./serverInternalPaths.ts";

it.layer(
  ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-internal-paths-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
  { excludeTestServices: true },
)("holdsServerInternalPaths", (it) => {
  it.effect("finds the server's own files in a folder, around it and behind a link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-internal-paths-other-" });
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const link = path.join(other, "link");
      yield* fs.symlink(path.dirname(config.stateDir), link);
      const holds = (folder: string) => holdsServerInternalPaths(config, folder);
      expect(yield* holds(config.stateDir)).toBe(true);
      expect(yield* holds(path.dirname(config.stateDir))).toBe(true);
      expect(yield* holds(path.join(config.secretsDir, "deep"))).toBe(true);
      expect(yield* holds(link)).toBe(true);
      expect(yield* holds(other)).toBe(false);
      expect(yield* holds(config.stateDir + "-beside")).toBe(false);
    }),
  );
});
