import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { rs } from "@rstest/core";
import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DesktopBackendBootstrap } from "@t3tools/contracts/desktopBootstrap";
import { projectBrowserFeatures } from "@t3tools/plugin-api/browser-selection";
import type { FeatureDependencyDefinition } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  CompanionLibc,
  selectCompanionVariant,
  verifyInstalledCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import { projectServerFeatures } from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { readFeatureInstallation, readFeaturePin } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { packFeaturePlugin } from "../../../../scripts/pack-feature-plugin.ts";
import { featureToolName } from "./canonicalIdentity.ts";
import {
  companionPlatform,
  installer,
  onCompanionHost,
  writeCompanion,
} from "./featureCompanionFixture.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import { NATIVE_INPUT_ACCESS_FILE } from "./NativeInput.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeActivation = Schema.decodeEffect(DesktopBackendBootstrap.fields.featureActivation);

const packageEditor = Effect.fn("test.packageEditor")(function* (artifact: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const source = path.join(root, "editor");
  const files = path.join(root, "files");
  const selection = path.join(root, "editor.json");
  yield* fs.makeDirectory(files);
  yield* fs.copy(path.join(artifact, "files", "web"), path.join(files, "web"));
  const release = {
    format: 1,
    pluginId: "example/editor",
    releaseId: "editor-v1",
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    reactVersion: featureHostCompatibility.reactVersion,
    contributions: [
      { kind: "composer.editor", localId: "write", order: 0 },
      { kind: "replacement", localId: "compact", order: 1, slots: ["controls", "toolbar"] },
    ],
    artifacts: { web: { entry: "web/mf-manifest.json", expose: "./ui" } },
  };
  yield* fs.writeFileString(
    selection,
    JSON.stringify({ format: 1, plugins: [{ enabled: true, release }] }),
  );
  return { source, pin: yield* packFeaturePlugin(selection, files, source) };
});

const packageDependent = Effect.fn("test.packageDependent")(function* (
  artifact: string,
  releaseId = "search-v1",
  declaration: object = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const source = path.join(root, "search");
  const files = path.join(root, "files");
  const selection = path.join(root, "search.json");
  yield* fs.makeDirectory(files);
  for (const target of ["node", "web"]) {
    yield* fs.copy(path.join(artifact, "files", target), path.join(files, target));
  }
  yield* fs.writeFileString(
    path.join(files, "node", "t3-companion.json"),
    JSON.stringify({
      format: 1,
      pluginId: "example/companion",
      environment: ["EXAMPLE_DIR", "EXAMPLE_SHA256"],
      ...declaration,
    }),
  );
  const release = {
    format: 1,
    pluginId: "example/search",
    releaseId,
    ...featureHostCompatibility,
    operations: [{ localId: "search", version: "1", scope: "thread", access: "read" }],
    contributions: [{ kind: "toolbar", localId: "symbols", order: 0 }],
    artifacts: {
      node: { entry: "node/mf-manifest.json", expose: "./feature" },
      web: { entry: "web/mf-manifest.json", expose: "./ui" },
    },
  };
  yield* fs.writeFileString(
    selection,
    JSON.stringify({ format: 1, plugins: [{ enabled: true, release }] }),
  );
  return { source, pin: yield* packFeaturePlugin(selection, files, source) };
});

const declaration = {
  localId: "service",
  token: { id: "example.service", version: "1", scope: "project", target: "node" },
} as const;

const writeServiceCompanion = Effect.fn("test.writeServiceCompanion")(function* (
  definition: FeatureDependencyDefinition,
  releaseId = "service-v1",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const source = yield* fs.makeTempDirectoryScoped();
  const { pluginId } = definition;
  const { artifact, inventorySha256: original } = yield* writeCompanion(source, {
    nodeOnly: true,
    releaseId,
    resourceTarget: "resources/" + featureResourceDirectory(pluginId, releaseId),
  });
  const inventoryPath = path.join(artifact, "inventory.json");
  const inventory = JSON.parse(yield* fs.readFileString(inventoryPath));
  const bytes = new TextEncoder().encode(JSON.stringify({ ...inventory, pluginId }));
  const inventorySha256 = yield* digest.digestHex(Digest.sha256, bytes);
  yield* fs.writeFile(inventoryPath, bytes);
  if (original !== inventorySha256) {
    yield* fs.rename(artifact, path.join(path.dirname(artifact), inventorySha256));
  }
  const manifestPath = path.join(source, "federation-artifacts.json");
  const manifest = JSON.parse(yield* fs.readFileString(manifestPath));
  manifest.pluginId = pluginId;
  manifest.variants[0].inventorySha256 = inventorySha256;
  Object.assign(manifest.variants[0].release, definition);
  const encoded = new TextEncoder().encode(JSON.stringify(manifest));
  yield* fs.writeFile(manifestPath, encoded);
  return {
    source,
    pluginId,
    inventorySha256,
    pin: yield* digest.digestHex(Digest.sha256, encoded),
  };
});

const writeProvider = (pluginId: string) =>
  writeServiceCompanion({ pluginId, providedServices: [declaration] });

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion installation",
  (it) => {
    it.effect(
      "pins a mixed selection across companion changes, selective disable and rollback",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const first = yield* writeCompanion(source, {
            hosted: true,
            resourceTarget:
              "resources/" + featureResourceDirectory("example/companion", "companion-v1"),
          });
          const editor = yield* packageEditor(first.artifact);
          const service = yield* installer(stateDir);
          yield* service.enable(source, first.pin);
          const legacy = yield* readFeaturePin(stateDir);
          expect(legacy).toEqual({ format: 2, lockSha256: first.pin, enabled: true });
          const mixed = yield* service.add(editor.source, editor.pin);
          expect(mixed.plugins.map(({ lockSha256 }) => lockSha256)).toEqual([
            first.pin,
            editor.pin,
          ]);
          const id = "example/editor/write";
          yield* service.selectEditor(id);
          const pin = yield* readFeaturePin(stateDir);
          const decodePin = Schema.decodeUnknownEffect(
            DesktopBackendBootstrap.fields.featureActivation,
          );
          expect(yield* decodePin(pin)).toEqual(pin);
          if (pin === "none") return yield* Effect.die("Expected a stored selection.");
          yield* decodePin({ ...pin, lockSha256: first.pin, enabled: false }).pipe(Effect.flip);
          yield* decodePin({ format: 2, lockSha256: first.pin, enabled: true, entries: [] }).pipe(
            Effect.flip,
          );
          const second = yield* writeCompanion(source, { hosted: true, releaseId: "companion-v2" });
          const upgraded = yield* service.enable(source, second.pin);
          expect(upgraded.selectedEditor).toBe(id);
          expect(upgraded.plugins.map(({ lockSha256 }) => lockSha256)).toEqual([
            second.pin,
            editor.pin,
          ]);
          yield* fs.remove(source, { recursive: true });
          const offline = yield* onCompanionHost(readFeatureInstallation(stateDir, pin));
          expect(offline?.selection.selectedEditor).toBe(id);
          expect(offline?.selection.plugins[0]?.release.releaseId).toBe(first.releaseId);
          expect(offline?.resourceRoots.has(first.pluginId)).toBe(true);
          expect(offline?.nodeFiles.size).toBe(2);
          expect(offline?.webFiles.size).toBe(4);
          expect((yield* service.enable(source, first.pin)).plugins[0]?.lockSha256).toBe(first.pin);
          expect(yield* service.rollback()).toEqual(upgraded);
          const withoutCompanion = yield* service.disable(first.pluginId);
          expect(withoutCompanion.selectedEditor).toBe(id);
          expect(withoutCompanion.plugins.map(({ enabled }) => enabled)).toEqual([false, true]);
          expect((yield* onCompanionHost(readFeatureInstallation(stateDir)))?.nodeFiles.size).toBe(
            0,
          );
          expect(yield* service.rollback()).toEqual(upgraded);
          const withoutEditor = yield* service.disable("example/editor");
          expect(withoutEditor.selectedEditor).toBeUndefined();
          expect(withoutEditor.plugins.map(({ enabled }) => enabled)).toEqual([true, false]);
          yield* service.selectEditor(id).pipe(Effect.flip);
          expect(yield* service.rollback()).toEqual(upgraded);
          const single = yield* service.install(editor.source, editor.pin);
          expect(single.plugins.map(({ lockSha256 }) => lockSha256)).toEqual([editor.pin]);
          expect(yield* readFeaturePin(stateDir)).toMatchObject({
            format: 1,
            lockSha256: editor.pin,
          });
          expect(yield* service.rollback()).toEqual(upgraded);
          yield* service.disable("example/editor");
          expect((yield* service.enableInstalled("example/editor")).selectedEditor).toBe(id);
        }).pipe(Effect.scoped),
    );

    it.effect("keeps the footer and editor choices independent until their plugin is removed", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const companion = yield* writeCompanion(source, { hosted: true });
        const layout = yield* packageEditor(companion.artifact);
        const selectedEditor = "example/editor/write";
        const selectedReplacement = "example/editor/compact";
        // Each read starts from disk, as the server and the desktop window do after a restart.
        const restarted = Effect.gen(function* () {
          const { selection } = (yield* onCompanionHost(readFeatureInstallation(stateDir)))!;
          const { plugins: _, format: _format, ...choices } = projectBrowserFeatures(selection);
          return choices;
        });
        yield* (yield* installer(stateDir)).add(layout.source, layout.pin);
        const original = yield* readFeaturePin(stateDir);
        const service = yield* installer(stateDir);
        yield* service.selectFooter(selectedEditor).pipe(Effect.flip);
        yield* service.selectFooter("example/absent/compact").pipe(Effect.flip);
        expect(yield* readFeaturePin(stateDir)).toEqual(original);

        yield* service.selectFooter(selectedReplacement);
        expect(yield* restarted).toEqual({ selectedReplacement });
        const pin = yield* readFeaturePin(stateDir);
        expect(yield* decodeActivation(pin)).toEqual(pin);
        yield* service.selectEditor(selectedEditor);
        yield* service.enable(source, companion.pin);
        expect(yield* restarted).toEqual({ selectedEditor, selectedReplacement });
        yield* service.selectEditor(undefined);
        expect(yield* restarted).toEqual({ selectedReplacement });
        yield* service.rollback();
        expect(yield* restarted).toEqual({ selectedEditor, selectedReplacement });

        yield* service.disable("example/editor");
        expect(yield* restarted).toEqual({});
        yield* service.enableInstalled("example/editor");
        expect(yield* restarted).toEqual({ selectedEditor, selectedReplacement });
        yield* service.disable("example/editor");
        yield* service.selectFooter(undefined);
        yield* service.enableInstalled("example/editor");
        expect(yield* restarted).toEqual({ selectedEditor });

        yield* service.selectFooter(selectedReplacement);
        yield* service.uninstall("example/editor");
        expect(yield* restarted).toEqual({});
        yield* service.add(layout.source, layout.pin);
        expect(yield* restarted).toEqual({});

        yield* service.uninstall(companion.pluginId);
        yield* service.selectFooter(selectedReplacement);
        yield* service.selectFooter(undefined);
        expect(yield* readFeaturePin(stateDir)).toEqual(original);
      }).pipe(Effect.scoped),
    );

    it.effect("offers a footer in the catalog and names it in a rollback", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const { artifact } = yield* writeCompanion(source, { hosted: true });
        const layout = yield* packageEditor(artifact);
        yield* (yield* installer(stateDir)).add(layout.source, layout.pin);
        const open = (environment: NodeJS.ProcessEnv = {}) =>
          PluginCatalog.PluginCatalog.pipe(
            Effect.provide(
              PluginCatalog.layer(stateDir).pipe(
                Layer.provide(
                  Layer.merge(
                    ProviderPluginInstaller.layer(stateDir),
                    FeaturePluginInstaller.layer(stateDir),
                  ),
                ),
              ),
            ),
            Effect.provideService(HostProcess.Environment, {
              T3CODE_PLUGIN_REGISTRY_URL: "",
              ...environment,
            }),
            onCompanionHost,
          );
        const id = "example/editor/compact";
        const catalog = yield* open();
        const select = { action: "setComposerFooter", id } as const;
        const selected = yield* catalog.change(select);
        expect(selected.restartRequired).toBe(true);
        expect(selected.plugins[0]).toMatchObject({
          composerEditors: [{ id: "example/editor/write", selected: false }],
          composerFooters: [{ id, selected: true }],
        });
        const restarted = yield* open();
        expect((yield* restarted.list()).restartRequired).toBe(false);
        const reset = yield* restarted.change({ ...select, id: null });
        expect(reset.restartRequired).toBe(true);
        expect(reset.plugins[0]?.composerFooters).toEqual([{ id, selected: false }]);
        const preview = yield* restarted.change({ action: "previewRollback", kind: "feature" });
        expect(preview.rollback?.selectedReplacement).toBe(id);
        const overridden = yield* open({ T3CODE_FEATURE_PLUGINS: '{"format":1,"plugins":[]}' });
        yield* overridden.change(select).pipe(Effect.flip);
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
    );

    it.effect("reuses the verified lock when repeating a healthy local install or add", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const source = yield* fs.makeTempDirectoryScoped();
        const { artifact } = yield* writeCompanion(source, { hosted: true });
        const editor = yield* packageEditor(artifact);
        const service = yield* installer(stateDir);
        const initial = yield* service.install(editor.source, editor.pin);
        const root = path.join(stateDir, "feature-artifacts");
        const activation = path.join(root, "activation.json");
        const saved = yield* fs.readFileString(activation);
        const lock = path.join(root, "locks", editor.pin + ".json");
        yield* fs.utimes(lock, 1, 1);
        const { mtime } = yield* fs.stat(lock);
        for (const repeat of [service.install, service.add]) {
          expect(yield* repeat(editor.source, editor.pin)).toEqual(initial);
          expect((yield* fs.stat(lock)).mtime).toEqual(mtime);
          expect(yield* fs.readFileString(activation)).toBe(saved);
        }
        yield* service.disable("example/editor");
        expect((yield* service.add(editor.source, editor.pin)).plugins[0]?.enabled).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps an approved companion outside the activation record older versions read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const root = path.join(stateDir, "feature-artifacts");
        const activation = path.join(root, "activation.json");
        const pluginId = "example/search";
        const identity = { pluginId, companionPluginId: "example/companion" };
        const companion = yield* writeCompanion(source, { incompatible: true });
        const dependent = yield* packageDependent(companion.artifact);
        const service = yield* installer(stateDir);
        const companions = Effect.suspend(service.status).pipe(
          Effect.map((status) => status?.companions),
        );

        const selfApproved = yield* packageDependent(companion.artifact, "search-v1", {
          manifestSha256: companion.pin,
        });
        const refused = yield* service.add(selfApproved.source, selfApproved.pin).pipe(Effect.flip);
        expect(refused.message).toBe("Invalid feature companion declaration.");
        const added = yield* service.add(dependent.source, dependent.pin);
        expect(added.companions).toEqual([{ ...identity, state: "missing" }]);
        yield* service.useCompanion(pluginId, source, "0".repeat(64)).pipe(Effect.flip);
        expect(yield* companions).toEqual(added.companions);

        const before = yield* fs.readFileString(activation);
        const linked = yield* service.useCompanion(pluginId, source, companion.pin);
        const ready = [{ ...identity, state: "ready", manifestSha256: companion.pin }];
        expect(linked.companions).toEqual(ready);
        expect(yield* fs.readFileString(activation)).toBe(before);

        const update = yield* packageDependent(companion.artifact, "search-v2");
        expect((yield* service.add(update.source, update.pin)).companions).toEqual(ready);
        expect((yield* service.disable(pluginId)).companions).toEqual([]);
        expect((yield* service.rollback()).companions).toEqual(ready);

        const partial = yield* installer(stateDir).pipe(
          Effect.provideService(HostProcess.Environment, { EXAMPLE_DIR: source }),
        );
        expect((yield* partial.status())?.companions).toMatchObject([
          { state: "partial-override" },
        ]);

        const engine = path.join(
          root,
          "installed",
          companion.inventorySha256,
          "files",
          companion.resources,
          "engine.mjs",
        );
        yield* fs.chmod(engine, 0o600);
        yield* fs.writeFileString(engine, "damaged();");
        expect(yield* companions).toMatchObject([{ state: "invalid" }]);
        yield* service.useCompanion(pluginId, source, companion.pin);
        expect(yield* companions).toEqual(ready);
        const pins = path.join(root, "companions.json");
        const saved = yield* fs.readFileString(pins);
        const target = path.join(source, "unrelated.json");
        const refusesEveryChange = Effect.fnUntraced(function* (problem: RegExp) {
          const selection = yield* fs.readFileString(activation);
          for (const change of [
            service.useCompanion(pluginId, source, companion.pin),
            service.forgetCompanion(pluginId),
            service.uninstall(pluginId),
          ]) {
            expect((yield* Effect.flip(change)).message).toMatch(problem);
          }
          expect(yield* fs.readFileString(activation)).toBe(selection);
        });
        yield* fs.writeFileString(pins, "{");
        expect(yield* companions).toMatchObject([{ state: "invalid" }]);
        yield* refusesEveryChange(/companions\.json\. Move or delete that file/);
        expect(yield* fs.readFileString(pins)).toBe("{");
        yield* fs.writeFileString(pins, saved);
        yield* fs.rename(pins, target);
        yield* fs.symlink(target, pins);
        yield* refusesEveryChange(/must be a regular file/);
        expect(yield* fs.readFileString(target)).toBe(saved);
        yield* fs.remove(pins);
        yield* fs.rename(target, pins);
        expect((yield* service.forgetCompanion(pluginId))?.companions).toEqual(added.companions);

        yield* service.useCompanion(pluginId, source, companion.pin);
        const editor = yield* packageEditor(companion.artifact);
        yield* service.install(editor.source, editor.pin);
        expect((yield* service.rollback()).companions).toEqual(added.companions);

        yield* service.useCompanion(pluginId, source, companion.pin);
        yield* service.uninstall(pluginId);
        expect(yield* fs.exists(engine)).toBe(false);
        // A later plugin with this ID must not inherit the approval.
        const again = yield* service.add(update.source, update.pin);
        expect(again.companions).toEqual(added.companions);
        const [release] = again.plugins.map((plugin) => plugin.release.artifacts.web!.entry);
        const node = path.join(root, "installed", release!.split("/")[3]!, "files", "node");
        yield* fs.chmod(path.join(node, "remoteEntry.js"), 0o600);
        yield* fs.writeFileString(path.join(node, "remoteEntry.js"), "damaged");
        const damaged = yield* service
          .useCompanion(pluginId, source, companion.pin)
          .pipe(Effect.flip);
        expect(damaged.message).toMatch(/'example\/search' is damaged/);
      }).pipe(Effect.scoped),
    );

    it.effect("shares an enabled companion with its dependent and repairs it for both", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const root = path.join(stateDir, "feature-artifacts");
        const companion = yield* writeCompanion(source);
        const dependent = yield* packageDependent(companion.artifact);
        const service = yield* installer(stateDir);
        yield* service.add(dependent.source, dependent.pin);
        const ready = [{ state: "ready", manifestSha256: companion.pin }];
        const enabled = yield* service.enable(source, companion.pin);
        expect(enabled.companions).toMatchObject(ready);
        const engine = path.join(
          root,
          "installed",
          companion.inventorySha256,
          "files",
          companion.resources,
          "engine.mjs",
        );
        const manifest = path.join(root, "locks", companion.pin + ".json");
        for (const damaged of [engine, manifest]) {
          yield* fs.chmod(damaged, 0o600);
          yield* fs.writeFileString(damaged, "damaged();");
          const repaired = yield* service.useCompanion("example/search", source, companion.pin);
          expect(repaired.companions).toMatchObject(ready);
          expect(repaired.plugins.map((plugin) => plugin.enabled)).toEqual([true, true]);
        }
        const kept = yield* service.uninstall(companion.pluginId);
        expect(kept?.companions).toMatchObject(ready);
        yield* service.enable(source, companion.pin);
        yield* service.uninstall("example/search");
        const remaining = yield* service.status();
        expect(remaining?.plugins.map((plugin) => plugin.enabled)).toEqual([true]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "does not expose a damaged editor or restore it from a previous mixed selection",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const companion = yield* writeCompanion(source, { hosted: true });
          const editor = yield* packageEditor(companion.artifact);
          const service = yield* installer(stateDir);
          yield* service.install(editor.source, editor.pin);
          yield* service.selectEditor("example/editor/write");
          yield* service.enable(source, companion.pin);
          const root = path.join(stateDir, "feature-artifacts");
          const activation = path.join(root, "activation.json");
          const before = yield* fs.readFileString(activation);
          const [digest] = yield* fs.readDirectory(path.join(editor.source, "installed"));
          const entry = path.join(root, "installed", digest!, "files", "web", "remoteEntry.js");
          yield* fs.chmod(entry, 0o600);
          yield* fs.writeFileString(entry, "damaged");
          const damaged = yield* onCompanionHost(readFeatureInstallation(stateDir));
          expect(damaged?.selection.selectedEditor).toBeUndefined();
          expect(damaged?.selection.plugins.map(({ enabled }) => enabled)).toEqual([false, true]);
          expect(damaged?.webFiles.size).toBe(2);
          expect(damaged?.nodeFiles.size).toBe(2);
          yield* service.rollback().pipe(Effect.flip);
          yield* service.add(editor.source, "0".repeat(64)).pipe(Effect.flip);
          expect(yield* fs.readFileString(activation)).toBe(before);
          expect((yield* service.add(editor.source, editor.pin)).selectedEditor).toBe(
            "example/editor/write",
          );
          expect(yield* fs.readFileString(activation)).toBe(before);

          yield* fs.remove(entry);
          const disabled = yield* service.disable(companion.pluginId);
          expect(disabled.plugins.map(({ enabled }) => enabled)).toEqual([false, false]);
          expect(disabled.unavailable).toMatchObject([{ pluginId: "example/editor" }]);
          expect(yield* (yield* installer(stateDir)).status()).toEqual(disabled);
          const repaired = yield* service.add(editor.source, editor.pin);
          expect(repaired.selectedEditor).toBe("example/editor/write");
          expect(repaired.plugins.map(({ enabled }) => enabled)).toEqual([true, false]);
        }).pipe(Effect.scoped),
    );

    describe("stage", () => {
      it.effect("validates operation references and resource targets on other machines", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          yield* writeCompanion(source);
          const manifest = JSON.parse(
            yield* fs.readFileString(path.join(source, "federation-artifacts.json")),
          );
          const foreign = structuredClone(manifest.variants[0]);
          foreign.platform = "linux";
          foreign.libc = "glibc";
          manifest.variants.push(foreign);
          const select = () =>
            onCompanionHost(
              selectCompanionVariant(new TextEncoder().encode(JSON.stringify(manifest))),
            );
          const problem = "Invalid feature release in the companion manifest.";
          expect((yield* select().pipe(Effect.flip)).problem).toBe(problem);
          foreign.release.projectWorkers[0].resources[0].platforms = ["linux"];
          expect((yield* select()).platform).toBe(companionPlatform);
          foreign.release.operations.push(foreign.release.operations[0]);
          expect((yield* select().pipe(Effect.flip)).problem).toBe(problem);
        }).pipe(Effect.scoped),
      );

      it.effect("selects a Linux build only when the process report identifies one libc", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          yield* writeCompanion(source, { hosted: true });
          const manifest = JSON.parse(
            yield* fs.readFileString(path.join(source, "federation-artifacts.json")),
          );
          const [variant] = manifest.variants;
          manifest.variants = ["musl", "glibc"].map((libc) => ({
            ...variant,
            platform: "linux",
            libc,
          }));
          const bytes = new TextEncoder().encode(JSON.stringify(manifest));

          const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
          const getReport = rs.spyOn(process.report, "getReport");
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              Object.defineProperty(process, "platform", platform);
              getReport.mockRestore();
            }),
          );
          const select = (report: object) =>
            Effect.suspend(() => {
              getReport.mockReturnValue(report);
              Object.defineProperty(process, "platform", { ...platform, value: "linux" });
              const libc = CompanionLibc.defaultValue();
              Object.defineProperty(process, "platform", platform);
              return selectCompanionVariant(bytes).pipe(
                Effect.provideService(CompanionLibc, libc),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.Architecture, "arm64"),
              );
            });
          const header = { glibcVersionRuntime: "2.39" };
          const sharedObjects = ["/lib/ld-musl-aarch64.so.1"];
          expect(yield* select({ header })).toMatchObject({ libc: "glibc" });
          expect(yield* select({ sharedObjects })).toMatchObject({ libc: "musl" });
          for (const unknown of [{}, { header, sharedObjects }]) {
            expect((yield* select(unknown).pipe(Effect.flip)).message).toBe(
              "Cannot tell whether this Linux host uses glibc or musl.",
            );
          }
        }).pipe(Effect.scoped),
      );

      it.effect("stages the host variant idempotently without activating a plugin", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin, inventorySha256, resources } = yield* writeCompanion(source);
          const service = yield* installer(stateDir);
          const staged = yield* service.stage(source, pin);
          expect(staged).toContain(inventorySha256);
          expect(yield* service.stage(source, pin)).toEqual(staged);
          yield* fs.remove(source, { recursive: true });
          const root = path.join(stateDir, "feature-artifacts");
          expect(
            yield* fs.readFileString(
              path.join(root, "installed", inventorySha256, "files", resources, "engine.mjs"),
            ),
          ).toBe("export {};");
          expect(yield* fs.exists(path.join(root, "locks", pin + ".json"))).toBe(true);
          expect(yield* service.status()).toBeUndefined();
          expect(yield* fs.exists(path.join(stateDir, "plugin-artifacts"))).toBe(false);
        }).pipe(Effect.scoped),
      );

      it.effect.each([
        ["a wrong pin", "pin", "Companion manifest SHA-256 differs from the trusted pin."],
        [
          "a modified inventory",
          "inventory",
          "Inventory SHA-256 differs from the companion manifest.",
        ],
        ["a modified file", "file", "Artifact file size or SHA-256 differs from inventory."],
        ["an undeclared file", "extra", "Artifact contains an undeclared entry."],
        [
          "a duplicate file",
          "node/remoteEntry.js",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a case-only alias",
          "node/RemoteEntry.js",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a file used as a directory",
          "node/remoteEntry.js/child",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a worker resource with the wrong mode",
          "mode",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a worker resource target outside the release directory",
          "resource-target",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a host below the Node-API minimum",
          "napi",
          `No companion variant supports ${companionPlatform}/arm64 with Node-API 7.`,
        ],
      ] as const)("refuses %s and keeps the previous selection", ([, fault, problem]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const good = yield* fs.makeTempDirectoryScoped();
          const bad = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const previous = yield* writeCompanion(good);
          yield* (yield* installer(stateDir)).stage(good, previous.pin);
          const selectionPath = path.join(stateDir, "feature-artifacts", "activation.json");
          const before = "existing selection";
          yield* fs.writeFileString(selectionPath, before);
          const candidate = yield* writeCompanion(bad, {
            releaseId: "companion-v2",
            nativeWorker: fault === "mode",
            ...(fault.startsWith("node/") && { conflictingPath: fault }),
            ...(fault === "resource-target" && { resourceTarget: "resources/other-release" }),
          });
          if (fault === "inventory") {
            yield* fs.writeFileString(path.join(candidate.artifact, "inventory.json"), "{}", {
              flag: "a",
            });
          }
          if (fault === "file") {
            yield* fs.writeFileString(
              path.join(candidate.artifact, "files", "web", "remoteEntry.js"),
              "self.ui = {}",
            );
          }
          if (fault === "extra") {
            yield* fs.writeFileString(path.join(candidate.artifact, "files", "web", "x.js"), "");
          }
          const pin = fault === "pin" ? "0".repeat(64) : candidate.pin;
          const failure = yield* (yield* installer(stateDir, fault === "napi" ? 7 : 10))
            .stage(bad, pin)
            .pipe(Effect.flip);
          expect(failure.message).toBe(problem);
          expect(yield* fs.readFileString(selectionPath)).toBe(before);
        }).pipe(Effect.scoped),
      );
    });
    it.effect.each([
      { flavor: "paired", nodeOnly: false },
      { flavor: "Node-only", nodeOnly: true },
    ])(
      "enables a $flavor companion, reuses it offline, disables and rolls back independently of providers",
      ({ nodeOnly }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const providerRoot = path.join(stateDir, "plugin-artifacts");
          const providerActivation = path.join(providerRoot, "activation.json");
          yield* fs.makeDirectory(providerRoot);
          yield* fs.writeFileString(providerActivation, "previous provider selection");
          const pluginId = "example/companion";
          const first = yield* writeCompanion(source, {
            hosted: !nodeOnly,
            nodeOnly,
            resourceTarget: "resources/" + featureResourceDirectory(pluginId, "companion-v1"),
          });
          const service = yield* installer(stateDir);
          expect((yield* service.enable(source, first.pin)).canRollback).toBe(false);
          const second = yield* writeCompanion(source, {
            hosted: !nodeOnly,
            nodeOnly,
            releaseId: "companion-v2",
            resourceTarget: "resources/" + featureResourceDirectory(pluginId, "companion-v2"),
          });
          const active = yield* service.enable(source, second.pin);
          expect(active.canRollback).toBe(true);
          expect(active.plugins[0]?.release.releaseId).toBe(second.releaseId);
          yield* fs.remove(source, { recursive: true });
          expect(yield* service.enable(source, second.pin)).toEqual(active);
          expect(yield* service.status()).toEqual(active);
          const installed = yield* onCompanionHost(readFeatureInstallation(stateDir));
          const prefix = "/federation/installed/" + second.inventorySha256;
          const root = yield* fs.realPath(path.join(stateDir, "feature-artifacts", "installed"));
          const selectedRoot = path.join(root, second.inventorySha256, "files", "resources");
          const resourceRoot = installed?.resourceRoots.get(pluginId);
          expect(resourceRoot).toBe(selectedRoot);
          if (!resourceRoot || !installed?.selection.plugins[0]) {
            return yield* Effect.die("Expected the verified selected release and resource root.");
          }
          const selected = projectServerFeatures(installed.selection).plugins[0];
          if (!selected?.enabled) return yield* Effect.die("Expected an enabled Node release.");
          const { release } = selected;
          const workerFile = path.join(path.dirname(selectedRoot), second.resources, "engine.mjs");
          const digest = yield* Digest.Digest;
          const bytes = new TextEncoder().encode("export {};");
          const workers = yield* onCompanionHost(
            WorkerResources.FeatureWorkerResources.pipe(Effect.provide(WorkerResources.layer)),
          );
          const prepared = yield* workers.prepare(
            release,
            {
              localId: "project",
              version: 1,
              resources: [
                {
                  localId: "engine",
                  kind: "data",
                  path: "engine.mjs",
                  size: bytes.length,
                  sha256: yield* digest.digestHex(Digest.sha256, bytes),
                  platforms: [companionPlatform],
                  architectures: ["arm64"],
                  maxInputBytes: 1024,
                  maxFrameBytes: 1024,
                },
              ],
            },
            resourceRoot,
          );
          const stagedFile = yield* prepared
            .bind(
              {
                project: {
                  environmentId: EnvironmentId.make("fixture"),
                  projectId: ProjectId.make("fixture"),
                  title: "Companion fixture",
                  workspaceRoot: stateDir,
                  archived: false,
                  repositories: [],
                },
                workerId: "project",
                generation: "fixture",
                cache: { directory: stateDir, revision: "fixture", retention: "derived" },
                worktrees: () => Effect.succeed({ items: [], complete: true }),
              },
              () => true,
              yield* Effect.scope,
            )
            .dataPath("engine");
          expect(stagedFile).not.toBe(workerFile);
          expect(yield* fs.readFileString(stagedFile)).toBe("export {};");
          expect(release.artifacts.node.entry).toBe(
            nodeOnly ? prefix + "/node/mf-manifest.json" : "node/mf-manifest.json",
          );
          expect(release.artifacts.web?.entry).toBe(
            nodeOnly ? undefined : prefix + "/web/mf-manifest.json",
          );
          expect(installed.nodeFiles.has(prefix + "/node/mf-manifest.json")).toBe(true);
          expect(installed?.nodeFiles.has(prefix + "/node/remoteEntry.js")).toBe(true);
          expect(installed.webFiles.has(prefix + "/web/remoteEntry.js")).toBe(!nodeOnly);
          if (nodeOnly) {
            expect(installed.webFiles.size).toBe(0);
            expect(projectBrowserFeatures(installed.selection).plugins).toEqual([]);
          }
          // A cached older release must not supply resources for a missing or damaged selection.
          const moved = path.join(stateDir, "moved-engine.mjs");
          yield* fs.rename(workerFile, moved);
          expect(
            (yield* onCompanionHost(readFeatureInstallation(stateDir)))?.resourceRoots.size,
          ).toBe(0);
          if (!(yield* HostProcess.isWindows)) {
            yield* fs.symlink(moved, workerFile);
            expect(
              (yield* onCompanionHost(readFeatureInstallation(stateDir)))?.resourceRoots.size,
            ).toBe(0);
            yield* fs.remove(workerFile);
          }
          yield* fs.writeFileString(workerFile, "export [];");
          expect(
            (yield* onCompanionHost(readFeatureInstallation(stateDir)))?.resourceRoots.size,
          ).toBe(0);
          yield* fs.remove(workerFile);
          yield* fs.rename(moved, workerFile);
          expect((yield* service.rollback()).plugins[0]?.release.releaseId).toBe(first.releaseId);
          expect(
            (yield* onCompanionHost(readFeatureInstallation(stateDir)))?.resourceRoots.get(
              pluginId,
            ),
          ).toBe(path.join(root, first.inventorySha256, "files", "resources"));
          expect((yield* service.disable()).plugins[0]?.enabled).toBe(false);
          const disabled = yield* onCompanionHost(readFeatureInstallation(stateDir));
          expect(disabled?.webFiles.size).toBe(0);
          expect(disabled?.resourceRoots.size).toBe(0);
          expect((yield* service.rollback()).plugins[0]?.enabled).toBe(true);
          expect(yield* fs.readFileString(providerActivation)).toBe("previous provider selection");
        }).pipe(Effect.scoped),
    );

    it.effect(
      "keeps activation and rollback unchanged when enabling an unsupported release or a corrupted artifact",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const service = yield* installer(stateDir);
          const initial = yield* writeCompanion(source, { hosted: true });
          yield* service.enable(source, initial.pin);
          const activation = path.join(stateDir, "feature-artifacts", "activation.json");
          const before = yield* fs.readFileString(activation);
          const unsupported = yield* writeCompanion(source, {
            incompatible: true,
            releaseId: "unsupported",
          });
          const refusal = yield* service.enable(source, unsupported.pin).pipe(Effect.flip);
          expect(refusal.message).toMatch(/unsupported by this host|different version of T3 Code/);
          const badExpansion = yield* writeCompanion(source, {
            invalidExpansion: true,
            releaseId: "bad-expansion",
          });
          expect(
            (yield* service.enable(source, badExpansion.pin).pipe(Effect.flip)).message,
          ).toMatch(/Expanded worker resource/);
          // Reads of installed files skip the expansion, but still hash its compressed bytes.
          const variant = yield* onCompanionHost(
            selectCompanionVariant(
              yield* fs.readFile(path.join(source, "federation-artifacts.json")),
            ),
          );
          const data = path.join(badExpansion.artifact, "files", badExpansion.resources, "data.gz");
          for (const file of (yield* fs.readDirectory(badExpansion.artifact, {
            recursive: true,
          })).map((name) => path.join(badExpansion.artifact, name))) {
            if ((yield* fs.lstat(file)).type === "File") yield* fs.chmod(file, 0o444);
          }
          const read = verifyInstalledCompanionArtifact(badExpansion.artifact, variant);
          expect((yield* read).files.size).toBe(6);
          yield* fs.chmod(data, 0o644);
          const bytes = yield* fs.readFile(data);
          bytes[bytes.length - 1]! ^= 1;
          yield* fs.writeFile(data, bytes);
          yield* fs.chmod(data, 0o444);
          expect((yield* read.pipe(Effect.flip)).message).toBe(
            "Artifact file size or SHA-256 differs from inventory.",
          );
          const corrupt = yield* writeCompanion(source, { hosted: true, releaseId: "corrupt" });
          yield* fs.writeFileString(
            path.join(corrupt.artifact, "files", "web", "remoteEntry.js"),
            "invalid",
          );
          const failure = yield* service.enable(source, corrupt.pin).pipe(Effect.flip);
          expect(failure.message).toBe("Artifact file size or SHA-256 differs from inventory.");
          expect(yield* fs.readFileString(activation)).toBe(before);
          expect((yield* service.status())?.plugins[0]?.release.releaseId).toBe(initial.releaseId);
        }).pipe(Effect.scoped),
    );

    it.effect("preserves the active pin when a replacement requires an unselected service", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const initial = yield* writeCompanion(source, { hosted: true });
        const active = yield* service.enable(source, initial.pin);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activation);

        const replacement = yield* writeServiceCompanion({
          pluginId: initial.pluginId,
          requiredServices: [{ ...declaration, providers: ["example/provider"] }],
        });
        const failure = yield* service
          .enable(replacement.source, replacement.pin)
          .pipe(Effect.flip);
        expect(failure.message).toContain("missing-service:service");
        expect(yield* fs.readFileString(activation)).toBe(before);
        expect(yield* (yield* installer(stateDir)).status()).toEqual(active);
      }).pipe(Effect.scoped),
    );

    it.effect("rejects an ambiguous provider during repair in either service order", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* writeProvider("example/root");
        const required = { ...declaration, providers: [root.pluginId] } as const;
        const middle = yield* writeServiceCompanion({
          pluginId: "example/middle",
          providedServices: [declaration],
          requiredServices: [required],
        });
        const other = yield* writeProvider("example/other");
        const choice = {
          ...declaration,
          localId: "choice",
          providers: [middle.pluginId, other.pluginId],
        } as const;
        for (const requiredServices of [
          [choice, required],
          [required, choice],
        ] as const) {
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const service = yield* installer(stateDir);
          const consumer = yield* writeServiceCompanion({
            pluginId: "example/consumer",
            requiredServices,
          });
          for (const plugin of [root, middle, consumer])
            yield* service.enable(plugin.source, plugin.pin);
          const disabled = yield* service.disable(root.pluginId);
          const activation = path.join(stateDir, "feature-artifacts", "activation.json");
          const before = yield* fs.readFileString(activation);
          const failure = yield* service.enable(other.source, other.pin).pipe(Effect.flip);
          expect(failure.message).toContain("ambiguous-service:choice");
          expect(yield* fs.readFileString(activation)).toBe(before);
          const restarted = yield* installer(stateDir);
          expect(yield* restarted.status()).toEqual(disabled);
          expect((yield* restarted.enable(root.source, root.pin)).unavailable).toEqual([]);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a blocked provider replaceable only by a compatible release", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const root = yield* writeProvider("example/root");
        const middle = yield* writeServiceCompanion({
          pluginId: "example/middle",
          providedServices: [declaration],
          requiredServices: [{ ...declaration, providers: [root.pluginId] }],
        });
        const consumer = yield* writeServiceCompanion({
          pluginId: "example/consumer",
          requiredServices: [{ ...declaration, providers: [middle.pluginId] }],
        });
        const incompatible = yield* writeServiceCompanion({
          pluginId: middle.pluginId,
          providedServices: [{ ...declaration, token: { ...declaration.token, version: "2" } }],
        });
        for (const plugin of [root, middle, consumer])
          yield* service.enable(plugin.source, plugin.pin);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        for (const disableRoot of [false, true]) {
          if (disableRoot) yield* service.disable(root.pluginId);
          const before = yield* fs.readFileString(activation);
          const failure = yield* service
            .enable(incompatible.source, incompatible.pin)
            .pipe(Effect.flip);
          expect(failure.message).toContain("missing-service:service");
          expect(yield* fs.readFileString(activation)).toBe(before);
        }
        const restarted = yield* installer(stateDir);
        const entry = path.join(
          stateDir,
          "feature-artifacts",
          "installed",
          middle.inventorySha256,
          "files/node/remoteEntry.js",
        );
        yield* fs.remove(entry);
        const saved = yield* fs.readFileString(activation);
        yield* restarted.enable(middle.source, middle.pin);
        expect(yield* fs.readFileString(activation)).toBe(saved);
        expect((yield* restarted.rollback()).unavailable).toEqual([]);
        yield* restarted.disable(root.pluginId);
        const repair = yield* writeProvider(middle.pluginId);
        expect((yield* restarted.enable(repair.source, repair.pin)).unavailable).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["enable", "rollback"])(
      "rejects %s when a damaged provider would stop supplying a required service",
      (operation) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const service = yield* installer(stateDir);
          const provider = yield* writeProvider("example/provider");
          const replacement = yield* writeServiceCompanion({ pluginId: provider.pluginId }, "v2");
          const consumer = yield* writeServiceCompanion({
            pluginId: "example/consumer",
            requiredServices: [{ ...declaration, providers: [provider.pluginId] }],
          });
          yield* service.enable(provider.source, provider.pin);
          yield* service.enable(consumer.source, consumer.pin);
          yield* service.disable(provider.pluginId);
          yield* service.enable(replacement.source, replacement.pin);
          const active = yield* service.enable(provider.source, provider.pin);
          const root = path.join(stateDir, "feature-artifacts");
          const activation = path.join(root, "activation.json");
          const before = yield* fs.readFileString(activation);
          const artifact = path.join(root, "installed", provider.inventorySha256);
          const entry = path.join(artifact, "files", "node", "remoteEntry.js");
          const saved = path.join(stateDir, "saved.js");
          yield* fs.rename(entry, saved);
          expect((yield* service.status())?.plugins.map((p) => p.enabled)).toEqual([false, false]);

          const change =
            operation === "enable"
              ? service.enable(replacement.source, replacement.pin)
              : service.rollback();
          const failure = yield* change.pipe(Effect.flip);
          expect(failure.message).toContain("missing-service:service");
          expect(yield* fs.readFileString(activation)).toBe(before);
          yield* fs.rename(saved, entry);
          expect(yield* (yield* installer(stateDir)).status()).toEqual(active);
        }).pipe(Effect.scoped),
    );

    it.effect("keeps a working provider when another pin shares a damaged inventory", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const first = yield* writeProvider("example/first");
        const second = yield* writeProvider("example/second");
        const consumer = yield* writeServiceCompanion({
          pluginId: "example/consumer",
          requiredServices: [{ ...declaration, providers: [first.pluginId, second.pluginId] }],
        });
        const plugins = [first, consumer, second];
        for (const plugin of plugins) yield* service.stage(plugin.source, plugin.pin);
        const entries = plugins.map(({ pin }) => ({ format: 2, lockSha256: pin, enabled: true }));
        const root = path.join(stateDir, "feature-artifacts");
        const activation = path.join(root, "activation.json");
        const active = { format: 2, entries };
        const previous = { format: 2, entries: entries.slice(0, 2) };
        const saved = JSON.stringify({ format: 1, active, previous });
        yield* fs.writeFileString(activation, saved);
        const entry = path.join(
          root,
          "installed",
          second.inventorySha256,
          "files/node/remoteEntry.js",
        );
        yield* fs.remove(entry);
        const before = yield* service.status();
        expect(before?.plugins.map((plugin) => plugin.enabled)).toEqual([true, true, false]);

        const repin = yield* writeServiceCompanion({
          pluginId: second.pluginId,
          providedServices: [declaration],
          requiredServices: [{ ...declaration, providers: [first.pluginId] }],
        });
        const missing = yield* writeServiceCompanion({
          pluginId: second.pluginId,
          requiredServices: [{ ...declaration, providers: ["example/absent"] }],
        });
        for (const candidate of [missing, repin, second]) {
          expect(candidate.inventorySha256).toBe(second.inventorySha256);
          yield* service.enable(candidate.source, candidate.pin).pipe(Effect.flip);
          expect(yield* fs.readFileString(activation)).toBe(saved);
          expect(yield* fs.exists(entry)).toBe(false);
          expect(yield* (yield* installer(stateDir)).status()).toEqual(before);
        }
        yield* service.stage(second.source, second.pin).pipe(Effect.flip);
        yield* service.stage(repin.source, repin.pin);
        expect(yield* fs.readFileString(activation)).toBe(saved);
        expect(yield* fs.exists(entry)).toBe(false);
        expect(yield* (yield* installer(stateDir)).status()).toEqual(before);
        expect((yield* service.rollback()).unavailable).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("isolates an interrupted repin and retries with the same inventory", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const original = yield* writeProvider("example/provider");
        const replacement = yield* writeServiceCompanion({ pluginId: original.pluginId });
        expect(replacement.inventorySha256).toBe(original.inventorySha256);
        yield* service.enable(original.source, original.pin);
        const root = path.join(stateDir, "feature-artifacts");
        const activation = path.join(root, "activation.json");
        const saved = yield* fs.readFileString(activation);
        const entry = path.join(
          root,
          "installed",
          original.inventorySha256,
          "files/node/remoteEntry.js",
        );
        yield* fs.remove(entry);
        const before = yield* service.status();
        const blocked = path.join(root, "locks", replacement.pin + ".json");
        yield* fs.makeDirectory(blocked);
        yield* service.enable(replacement.source, replacement.pin).pipe(Effect.flip);
        expect(yield* fs.readFileString(activation)).toBe(saved);
        expect(yield* fs.exists(entry)).toBe(false);
        const restarted = yield* installer(stateDir);
        expect(yield* restarted.status()).toEqual(before);

        yield* fs.remove(blocked, { recursive: true });
        const repaired = yield* restarted.enable(replacement.source, replacement.pin);
        expect(repaired).toMatchObject({ lockSha256: replacement.pin, unavailable: [] });
        yield* fs.remove(replacement.source, { recursive: true });
        expect(yield* (yield* installer(stateDir)).status()).toEqual(repaired);
        expect(yield* restarted.enable(replacement.source, replacement.pin)).toEqual(repaired);
        yield* restarted.disable(original.pluginId);
        expect(yield* restarted.rollback()).toEqual(repaired);
        const installed = yield* onCompanionHost(readFeatureInstallation(stateDir));
        const resources = installed!.resourceRoots.get(original.pluginId)!;
        yield* restarted.stage(original.source, original.pin);
        yield* fs.remove(path.join(resources, "..", "node", "remoteEntry.js"));
        expect(yield* fs.exists(entry)).toBe(true);
        yield* restarted.enable(replacement.source, replacement.pin).pipe(Effect.flip);
        expect((yield* (yield* installer(stateDir)).status())?.plugins[0]?.enabled).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["new", "wider"])("rejects a %s ambiguity on enable and rollback", (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const first = yield* writeProvider("example/first");
        const second = yield* writeProvider("example/second");
        const third = yield* writeProvider("example/third");
        const consumer = yield* writeServiceCompanion({
          pluginId: "example/consumer",
          optionalServices: [
            {
              ...declaration,
              localId: "next",
              providers:
                kind === "new"
                  ? [first.pluginId, third.pluginId]
                  : [first.pluginId, second.pluginId, third.pluginId],
            },
            { ...declaration, localId: "existing", providers: [first.pluginId, second.pluginId] },
          ],
        });
        const plugins = [first, second, consumer, third];
        for (const plugin of plugins) yield* service.stage(plugin.source, plugin.pin);
        const entries = plugins.map(({ pin }) => ({ format: 2, lockSha256: pin, enabled: true }));
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const active = { format: 2, entries: entries.slice(0, 3) };
        const previous = { format: 2, entries };
        const saved = JSON.stringify({ format: 1, active, previous });
        yield* fs.writeFileString(activation, saved);
        for (const operation of [service.enable(third.source, third.pin), service.rollback()]) {
          const failure = yield* operation.pipe(Effect.flip);
          expect(failure.message).toContain("ambiguous-service:next");
          expect(yield* fs.readFileString(activation)).toBe(saved);
        }
        yield* fs.writeFileString(
          activation,
          JSON.stringify({ format: 1, active: previous, previous: active }),
        );
        expect((yield* service.rollback()).unavailable).toHaveLength(1);
        expect((yield* service.disable(second.pluginId)).unavailable).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("rejects an optional cycle through a provider awaiting repair", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const root = yield* writeProvider("example/root");
        const middle = yield* writeServiceCompanion({
          pluginId: "example/middle",
          providedServices: [declaration],
          requiredServices: [{ ...declaration, providers: [root.pluginId] }],
          optionalServices: [{ ...declaration, localId: "extra", providers: ["example/extra"] }],
        });
        const extra = { pluginId: "example/extra", providedServices: [declaration] } as const;
        const cyclic = yield* writeServiceCompanion({
          ...extra,
          optionalServices: [{ ...declaration, providers: [middle.pluginId] }],
        });
        yield* service.enable(root.source, root.pin);
        yield* service.enable(middle.source, middle.pin);
        const disabled = yield* service.disable(root.pluginId);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activation);
        const failure = yield* service.enable(cyclic.source, cyclic.pin).pipe(Effect.flip);
        expect(failure.message).toContain("dependency-cycle");
        expect(yield* fs.readFileString(activation)).toBe(before);
        const independent = yield* writeServiceCompanion(extra);
        const partial = yield* service.enable(independent.source, independent.pin);
        expect(partial.unavailable).toEqual(disabled.unavailable);
        expect((yield* service.enable(root.source, root.pin)).unavailable).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("repairs disabled providers one at a time without enabling a disabled consumer", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const first = yield* writeProvider("example/first");
        const second = yield* writeProvider("example/second");
        const consumer = yield* writeServiceCompanion({
          pluginId: "example/consumer",
          requiredServices: [
            { ...declaration, providers: [first.pluginId] },
            { ...declaration, localId: "other", providers: [second.pluginId] },
          ],
        });
        for (const plugin of [first, second, consumer])
          yield* service.enable(plugin.source, plugin.pin);
        const partial = yield* service.disable(first.pluginId);
        yield* service.disable(second.pluginId);
        const restarted = yield* installer(stateDir);
        expect(yield* restarted.rollback()).toEqual(partial);
        expect(partial.unavailable).toEqual([
          { pluginId: consumer.pluginId, reason: "missing-service:service" },
        ]);
        yield* restarted.disable(second.pluginId);
        const unrelated = yield* writeServiceCompanion({
          pluginId: "example/unrelated",
          optionalServices: [{ ...declaration, providers: [first.pluginId] }],
        });
        yield* restarted.enable(unrelated.source, unrelated.pin);
        yield* restarted.enable(first.source, first.pin);
        expect((yield* restarted.manageCompanions({ action: "status" })).companions).toMatchObject([
          { pluginId: first.pluginId, enabled: true },
          { pluginId: second.pluginId, enabled: false },
          { pluginId: consumer.pluginId, unavailable: true },
          { pluginId: unrelated.pluginId, enabled: true },
        ]);

        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activation);
        const broken = yield* writeServiceCompanion({ pluginId: first.pluginId }, "service-v2");
        const failure = yield* restarted.enable(broken.source, broken.pin).pipe(Effect.flip);
        expect(failure.message).toContain("missing-service:service");
        yield* restarted.rollback().pipe(Effect.flip);
        expect(yield* fs.readFileString(activation)).toBe(before);

        const restored = yield* restarted.enable(second.source, second.pin);
        expect(restored.unavailable).toEqual([]);
        expect(restored.plugins.every(({ enabled }) => enabled)).toBe(true);
        yield* restarted.disable(first.pluginId);
        yield* restarted.disable(consumer.pluginId);
        const repaired = yield* restarted.enable(first.source, first.pin);
        expect(repaired.plugins.map(({ enabled }) => enabled)).toEqual([true, true, false, true]);
        expect(yield* (yield* installer(stateDir)).status()).toEqual(repaired);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "uninstalls every release of one plugin, keeps the others and cannot roll it back",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const root = path.join(stateDir, "feature-artifacts");
          const files = Effect.gen(function* () {
            const locks = yield* fs.readDirectory(path.join(root, "locks"));
            return {
              locks: locks.sort(),
              installed: yield* fs.readDirectory(path.join(root, "installed")),
            };
          });
          const first = yield* writeCompanion(source, { hosted: true });
          const editor = yield* packageEditor(first.artifact);
          const service = yield* installer(stateDir);
          yield* service.add(editor.source, editor.pin);
          const editorOnly = yield* files;
          const { pluginId } = first;
          yield* service.enable(source, first.pin);
          const second = yield* writeCompanion(source, { hosted: true, releaseId: "companion-v2" });
          yield* service.enable(source, second.pin);
          yield* service.selectEditor("example/editor/write");
          yield* service.enable(source, second.pin);
          expect((yield* files).locks).toHaveLength(3);

          const missing = yield* service.uninstall("example/absent").pipe(Effect.flip);
          expect(missing.message).toMatch(/not installed/);
          const wrongKind = yield* service
            .manageCompanions({ action: "uninstall", pluginId: "example/editor" })
            .pipe(Effect.flip);
          expect(wrongKind.message).toMatch(/not installed/);

          const kept = yield* service.uninstall(pluginId);
          expect(kept?.plugins.map(({ release }) => release.pluginId)).toEqual(["example/editor"]);
          expect(kept?.selectedEditor).toBe("example/editor/write");
          const restored = yield* service.rollback();
          expect(restored.plugins.map(({ release }) => release.pluginId)).toEqual([
            "example/editor",
          ]);
          const after = yield* files;
          expect(after.locks).not.toContain(second.pin + ".json");
          expect(after.installed).toEqual(expect.arrayContaining(editorOnly.installed));
          expect(after.installed).not.toContain(second.inventorySha256);
          expect((yield* service.uninstall(pluginId).pipe(Effect.flip)).message).toMatch(
            /not installed/,
          );

          yield* service.enable(source, second.pin);
          yield* service.uninstall("example/editor");
          expect(yield* service.uninstall(pluginId)).toBeUndefined();
          expect(yield* service.status()).toBeUndefined();
          expect(yield* onCompanionHost(readFeatureInstallation(stateDir))).toBeUndefined();
          expect((yield* files).locks).not.toContain(second.pin + ".json");
          expect((yield* service.rollback().pipe(Effect.flip)).message).toMatch(/No previous/);
          expect((yield* service.enable(source, second.pin)).plugins[0]?.enabled).toBe(true);
        }).pipe(Effect.scoped),
    );

    // Any plugin that declares native input is treated alike, whatever it is called.
    it.effect.each([
      ["uninstall", "example/mac-windows"],
      ["rollback", "example/mac-windows"],
      ["uninstall", "example/other-windows"],
      ["rollback", "example/other-windows"],
    ] as const)(
      "revokes saved native input access before %s removes %s, which declares it",
      ([operation, nativePluginId]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const access = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
          let fault: "access" | "activation" | undefined;
          const broken = (target: string) =>
            fault && target.includes(fault) ? "/missing/x" : target;
          const service = yield* installer(stateDir).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              remove: (target, options) =>
                broken(target) === target ? fs.remove(target, options) : fs.remove("/missing/x"),
              rename: (from, to) => fs.rename(from, broken(to)),
            }),
          );
          const other = yield* fs.makeTempDirectoryScoped();
          const source = yield* fs.makeTempDirectoryScoped();
          yield* service.enable(other, (yield* writeCompanion(other, { hosted: true })).pin);
          const { pin } = yield* writeCompanion(source, {
            nativeInput: true,
            pluginId: nativePluginId,
          });
          yield* service.enable(source, pin);
          yield* fs.writeFileString(access, "saved");
          expect(yield* fs.exists(access)).toBe(true);
          const installed = service
            .status()
            .pipe(Effect.map((saved) => saved?.plugins.map(({ release }) => release.pluginId)));
          const change =
            operation === "uninstall" ? service.uninstall(nativePluginId) : service.rollback();

          fault = "access";
          yield* change.pipe(Effect.flip);
          expect(yield* installed).toContain(nativePluginId);
          fault = "activation";
          yield* change.pipe(Effect.flip);
          expect(yield* installed).toContain(nativePluginId);
          expect(yield* fs.exists(access)).toBe(false);
          fault = undefined;
          yield* change;
          expect(yield* installed).toEqual(["example/companion"]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "keeps saved native input access when a plugin that does not declare it changes",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const access = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
          const service = yield* installer(stateDir);
          const native = yield* fs.makeTempDirectoryScoped();
          const ordinary = yield* fs.makeTempDirectoryScoped();
          // The same files as a native input plugin, but the release does not declare it.
          const pluginId = "example/ordinary";
          yield* service.enable(native, (yield* writeCompanion(native, { nativeInput: true })).pin);
          const { pin } = yield* writeCompanion(ordinary, { hosted: true, pluginId });
          yield* service.enable(ordinary, pin);
          yield* fs.writeFileString(access, "saved");
          yield* service.disable(pluginId);
          yield* service.enable(ordinary, pin);
          yield* service.uninstall(pluginId);
          yield* service.enable(ordinary, pin);
          yield* service.rollback();
          expect(yield* fs.readFileString(access)).toBe("saved");
        }).pipe(Effect.scoped),
    );

    it.effect("keeps native input access through an update, but not from before a re-enable", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const access = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
        const service = yield* installer(stateDir);
        const first = yield* fs.makeTempDirectoryScoped();
        const second = yield* fs.makeTempDirectoryScoped();
        const pluginId = "example/mac-windows";
        const old = yield* writeCompanion(first, { nativeInput: true, pluginId });
        const update = yield* writeCompanion(second, {
          nativeInput: true,
          pluginId,
          releaseId: "companion-v2",
        });
        yield* service.enable(first, old.pin);
        yield* fs.writeFileString(access, "saved");
        yield* service.enable(second, update.pin);
        yield* service.enable(second, update.pin);
        expect(yield* fs.readFileString(access)).toBe("saved");

        yield* service.disable(pluginId);
        expect(yield* fs.exists(access)).toBe(false);
        // Until T3 restarts, the old host still runs and can save access again.
        yield* fs.writeFileString(access, "saved by the old host");
        yield* service.enable(second, update.pin);
        expect(yield* fs.exists(access)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["uninstall", "rollback"] as const)(
      "%s removes a plugin's permissions first, and a reinstall starts without them",
      (operation) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const settingsPath = path.join(stateDir, "settings.json");
          let fault: string | undefined;
          const service = yield* installer(stateDir).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              rename: (from, to) =>
                fs.rename(from, fault && to.endsWith(fault) ? "/missing/x" : to),
            }),
          );
          const kept = "example/kept";
          const removed = "example/removed";
          const approval = (tool: string) => ({
            projectId: "project",
            instanceId: "codex",
            server: "t3-code",
            tool,
          });
          const granted = (...plugins: ReadonlyArray<string>) => ({
            extensionSettings: { "example/removed/page:field": "saved" },
            pluginGeneration: Object.fromEntries(plugins.map((id) => [id, { enabled: true }])),
            codexMcpToolApprovals: [
              approval("t3_feedback"),
              ...(plugins.includes(removed) ? [approval("t3_plugin_04e54a375074b439_search")] : []),
              ...plugins.map((id) => approval(featureToolName(id, "search"))),
            ],
          });
          const grant = fs.writeFileString(settingsPath, encodeJson(granted(kept, removed)));
          const saved = fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeJson));
          const installed = service
            .status()
            .pipe(Effect.map((status) => status?.plugins.map(({ release }) => release.pluginId)));
          const first = yield* fs.makeTempDirectoryScoped();
          const second = yield* fs.makeTempDirectoryScoped();
          const third = yield* fs.makeTempDirectoryScoped();
          const other = yield* writeCompanion(first, { hosted: true, pluginId: kept });
          yield* service.enable(first, other.pin);
          const { pin } = yield* writeCompanion(second, { hosted: true, pluginId: removed });
          yield* service.enable(second, pin);
          yield* grant;
          const change =
            operation === "uninstall" ? service.uninstall(removed) : service.rollback();

          fault = "settings.json";
          yield* change.pipe(Effect.flip);
          expect(yield* installed).toEqual([kept, removed]);
          fault = "activation.json";
          yield* change.pipe(Effect.flip);
          expect(yield* installed).toEqual([kept, removed]);
          expect(yield* saved).toEqual(granted(kept));
          fault = undefined;
          yield* change;
          expect(yield* installed).toEqual([kept]);

          // Until T3 restarts, the removed plugin still runs and can be granted again.
          yield* grant;
          yield* service.enable(second, pin);
          expect(yield* saved).toEqual(granted(kept));

          yield* grant;
          const update = yield* writeCompanion(third, {
            hosted: true,
            pluginId: removed,
            releaseId: "companion-v2",
          });
          yield* service.enable(third, update.pin);
          yield* service.disable(removed);
          yield* service.enable(third, update.pin);
          expect(yield* saved).toEqual(granted(kept, removed));
        }).pipe(Effect.scoped),
    );

    it.effect("changing one plugin keeps the permissions of a plugin outside the selection", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const settingsPath = path.join(stateDir, "settings.json");
        const access = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const service = yield* installer(stateDir);
        // Packaged with the desktop app, or named by T3CODE_FEATURE_PLUGINS on another start.
        const granted = (...plugins: ReadonlyArray<string>) => ({
          pluginGeneration: Object.fromEntries(plugins.map((id) => [id, { enabled: true }])),
          codexMcpToolApprovals: plugins.map((id) => ({
            projectId: "project",
            instanceId: "codex",
            server: "t3-code",
            tool: featureToolName(id, "search"),
          })),
        });
        const outside = granted("example/packaged");
        const saved = fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeJson));
        yield* fs.writeFileString(settingsPath, encodeJson(outside));
        yield* fs.writeFileString(access, "saved");

        const source = yield* fs.makeTempDirectoryScoped();
        const { pin, pluginId, artifact } = yield* writeCompanion(source, { hosted: true });
        const editor = yield* packageEditor(artifact);
        yield* service.enable(source, pin);
        expect(yield* saved).toEqual(outside);
        yield* service.add(editor.source, editor.pin);
        yield* service.rollback();
        yield* service.uninstall(pluginId);
        expect(yield* saved).toEqual(outside);
        expect(yield* fs.exists(access)).toBe(true);

        // Nothing says what an unreadable selection held, so only the arriving plugin starts clean.
        yield* service.enable(source, pin);
        yield* fs.writeFileString(activation, "{");
        yield* fs.writeFileString(
          settingsPath,
          encodeJson(granted("example/packaged", "example/editor")),
        );
        yield* service.install(editor.source, editor.pin);
        expect(yield* saved).toEqual(outside);
        expect(yield* fs.exists(access)).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "enables only host-approved HTTPS pins and rolls back with verified offline files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin, inventorySha256, pluginId } = yield* writeCompanion(source, {
            hosted: true,
          });
          const prefix = "plugin-artifacts/installed/" + inventorySha256 + "/";
          const directory = "https://releases.example.test/companion/";
          const responses = new Map<string, Uint8Array>();
          for (const relative of [
            "federation-artifacts.json",
            ...[
              "inventory.json",
              "files/node/mf-manifest.json",
              "files/node/remoteEntry.js",
              "files/web/mf-manifest.json",
              "files/web/remoteEntry.js",
              "files/resources/release/engine.mjs",
            ].map((file) => prefix + file),
          ]) {
            responses.set(
              new URL(relative, directory).href,
              yield* fs.readFile(path.join(source, relative)),
            );
          }
          const requested: string[] = [];
          const fetch: typeof globalThis.fetch = async (input) => {
            const href = String(input);
            requested.push(href);
            const body = responses.get(href);
            return body === undefined
              ? new Response(null, { status: 404 })
              : new Response(Uint8Array.from(body));
          };
          const service = yield* installer(stateDir).pipe(
            Effect.provideService(HostProcess.Environment, {
              T3CODE_FEATURE_COMPANION_CATALOG: JSON.stringify([
                { title: "Example companion", source: directory, manifestSha256: pin },
              ]),
            }),
          );
          expect(yield* service.manageCompanions({ action: "status" })).toEqual({
            releases: [{ title: "Example companion", manifestSha256: pin }],
            companions: [],
            canRollback: false,
            canUninstall: true,
            overridden: false,
          });
          const unapproved = yield* service
            .manageCompanions({ action: "enable", manifestSha256: "a".repeat(64) })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.flip);
          expect(unapproved.message).toMatch(/not approved/);
          expect(requested).toEqual([]);
          const enable = service
            .manageCompanions({ action: "enable", manifestSha256: pin })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
          expect((yield* enable).companions[0]?.enabled).toBe(true);
          expect(requested).toEqual([...responses.keys()]);
          responses.clear();
          expect(
            (yield* service.manageCompanions({ action: "disable", pluginId })).companions[0]
              ?.enabled,
          ).toBe(false);
          expect(
            (yield* service.manageCompanions({ action: "rollback" })).companions[0]?.enabled,
          ).toBe(true);
          expect((yield* enable).companions[0]?.enabled).toBe(true);
          expect(requested).toHaveLength(7);
          expect(yield* service.manageCompanions({ action: "uninstall", pluginId })).toMatchObject({
            releases: [{ manifestSha256: pin }],
            companions: [],
            canRollback: false,
          });
          // The files are gone, so the unreachable publisher cannot be bypassed.
          yield* enable.pipe(Effect.flip);
          expect((yield* service.manageCompanions({ action: "status" })).companions).toEqual([]);
        }).pipe(Effect.scoped),
    );
  },
);
