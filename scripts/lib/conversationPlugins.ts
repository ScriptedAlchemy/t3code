import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import { notes, policy } from "@t3tools/plugin-thread-context/context-sources";
import {
  conversationIdentity,
  conversationRelease,
} from "@t3tools/plugin-thread-context/conversation-metadata";
import { draftRelease } from "@t3tools/plugin-thread-context/draft-metadata";
import { indexHelper, indexIdentity } from "@t3tools/plugin-thread-context/index-metadata";
import {
  requestNavigationIdentity,
  requestNavigationRelease,
} from "@t3tools/plugin-thread-context/request-navigation-metadata";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as FeaturePluginInstaller from "../../apps/server/src/plugins/FeaturePluginInstaller.ts";
import { packFeaturePlugin } from "../pack-feature-plugin.ts";
import { artifactSha256 } from "./plugin-artifact-staging.ts";
import { writeCompanion } from "./pluginCompanion.ts";

/** The launch's plugins with a server half; the composer one runs only in the browser. */
export const conversationServerPlugins = [
  notes.identity.pluginId,
  policy.identity.pluginId,
  conversationIdentity.pluginId,
  indexIdentity.pluginId,
  requestNavigationIdentity.pluginId,
];

const install = Effect.fn("ConversationPlugins.install")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("../../", import.meta.url));
    const fixtures = path.join(root, "examples/plugin-thread-context/dist");
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "t3-conversation-plugins-" });
    const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
      Effect.provide(FeaturePluginInstaller.layer(stateDir)),
    );
    for (const [name, directory, release, web] of [
      ["notes", "context/notes-node", notes.release, null],
      ["policy", "context/policy-node", policy.release, null],
      ["conversation", "conversation/node", conversationRelease, null],
      ["requests", "request-navigation/node", requestNavigationRelease, "request-navigation/web"],
    ] as const) {
      const files = path.join(temporary, name, "files");
      const dist = path.join(temporary, name, "companion");
      yield* fs.makeDirectory(files, { recursive: true });
      yield* fs.copy(path.join(fixtures, directory), path.join(files, "node"));
      if (web) yield* fs.copy(path.join(fixtures, web), path.join(files, "web"));
      const pin = yield* writeCompanion({
        release: release("node/mf-manifest.json"),
        files,
        dist,
      });
      yield* installer.enable(dist, pin);
    }
    const index = path.join(fixtures, "index-companion");
    const manifest = yield* fs.readFile(path.join(index, FEATURE_COMPANION_MANIFEST));
    yield* installer.enable(index, artifactSha256(manifest));

    const selection = path.join(temporary, "draft.json");
    yield* fs.writeFileString(
      selection,
      canonicalArtifactJson({
        format: 1,
        plugins: [{ enabled: true, release: draftRelease }],
      }),
    );
    const draft = path.join(temporary, "draft");
    const pin = yield* packFeaturePlugin(selection, path.join(fixtures, "draft"), draft);
    yield* installer.add(draft, pin);

    const installed = yield* readFeatureInstallation(stateDir);
    const resources = installed?.resourceRoots.get(indexIdentity.pluginId);
    if (resources === undefined) return yield* Effect.die("The index helper is not installed.");
    return path.join(
      resources,
      featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
      indexHelper.path,
    );
  },
  Effect.scoped,
  Effect.provide([NodeServices.layer, NodeCrypto.layer]),
);

/**
 * Installs the last launch's six plugins, because a stock app loads browser code only from
 * installed ones. Returns the index plugin's installed helper.
 */
export const installConversationPlugins = (stateDir: string) =>
  Effect.runPromise(install(stateDir));
