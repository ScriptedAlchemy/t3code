import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { readVaultInstallation } from "@t3tools/plugin-api/installation";
import { secretProviderHostCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as Catalog from "../secrets/SecretProviderCatalog.ts";
import { packPluginBuild } from "./packPlugin.ts";
import * as VaultPluginInstaller from "./VaultPluginInstaller.ts";

const kind = SecretProviderKind.make("test_vault");
const pluginId = "example/vault";
const otherId = "other/vault";
const manifest = canonicalizeJson({
  name: "test_vault",
  metaData: {
    globalName: "test_vault",
    publicPath: "auto",
    remoteEntry: { name: "remoteEntry.js", path: "", type: "commonjs-module" },
  },
  shared: [],
  remotes: [],
  exposes: [{ name: "secret-provider", assets: { js: { sync: ["remoteEntry.js"], async: [] } } }],
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const config = ServerConfig.layerTest(root, path.join(root, "home"));
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  const installer = yield* VaultPluginInstaller.VaultPluginInstaller.pipe(
    Effect.provide(VaultPluginInstaller.layer(stateDir)),
  );
  const pack = Effect.fnUntraced(function* (releaseId: string, owner = pluginId, vaultKind = kind) {
    const name = `${owner.replace("/", "-")}-${releaseId}`;
    const build = path.join(root, `build-${name}`);
    yield* fs.makeDirectory(path.join(build, "node"), { recursive: true });
    yield* fs.writeFileString(path.join(build, "node/mf-manifest.json"), manifest);
    yield* fs.writeFileString(path.join(build, "node/remoteEntry.js"), `// ${releaseId}`);
    yield* fs.writeFileString(
      path.join(build, "vault.json"),
      canonicalizeJson({
        format: 1,
        pluginId: owner,
        releaseId,
        ...secretProviderHostCompatibility,
        providers: [
          {
            localId: "vault",
            kind: vaultKind,
            label: "Test vault",
            referencePlaceholder: "test://item",
            invalidReferenceMessage: "Use a test reference.",
            configFields: [],
          },
        ],
        artifacts: { node: { entry: "./node/mf-manifest.json", expose: "./secret-provider" } },
      }),
    );
    return yield* packPluginBuild(build, path.join(root, name));
  });
  const packOther = (releaseId: string) =>
    pack(releaseId, otherId, SecretProviderKind.make("other_vault"));
  /** Changes the installed files of one release. */
  const damage = Effect.fnUntraced(function* (releaseId: string) {
    const installed = path.join(stateDir, "vault-artifacts/installed");
    for (const digest of yield* fs.readDirectory(installed)) {
      const remoteEntry = path.join(installed, digest, "files/node/remoteEntry.js");
      if ((yield* fs.readFileString(remoteEntry)) !== `// ${releaseId}`) continue;
      yield* fs.chmod(remoteEntry, 0o644);
      yield* fs.writeFileString(remoteEntry, "// changed");
      return;
    }
    return yield* Effect.die(`Release ${releaseId} is not installed.`);
  });
  /** What the next server start selects, without running any vault code. */
  const selected = Effect.map(readVaultInstallation(stateDir), (installation) =>
    installation?.selection.plugins.map(({ enabled, release }) => [release.releaseId, enabled]),
  );
  /** The vault's slot after a start: false when held but unavailable, undefined when absent. */
  const start = (environment: Record<string, string> = {}) =>
    Catalog.SecretProviderCatalog.pipe(
      Effect.map(({ descriptors, isAvailable }) => ({
        vault: descriptors.find((descriptor) => descriptor.kind === kind)?.available,
        onePassword: isAvailable(SecretProviderKind.make("one_password")),
      })),
      Effect.provide(Catalog.layer.pipe(Layer.provide(config))),
      Effect.provideService(HostProcess.Environment, environment),
    );
  return { fs, path, stateDir, installer, pack, packOther, damage, selected, start };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("vault installer", (it) => {
  it.effect("changes only the pinned vault selection, and rolls it back", () =>
    Effect.gen(function* () {
      const { installer, pack, selected } = yield* setup;
      const one = yield* pack("one");
      const two = yield* pack("two");
      const wrongPin = yield* Effect.flip(installer.install(one.output, two.sha256));
      expect(wrongPin.problem).toContain("pin");
      expect(yield* selected).toBeUndefined();

      yield* installer.install(one.output, one.sha256);
      yield* installer.install(two.output, two.sha256);
      expect(yield* selected).toEqual([["two", true]]);
      yield* installer.rollback();
      expect(yield* selected).toEqual([["one", true]]);
      yield* installer.setEnabled(pluginId, false);
      expect(yield* selected).toEqual([["one", false]]);
      yield* installer.setEnabled(pluginId, true);
      expect(yield* selected).toEqual([["one", true]]);
    }),
  );

  it.effect("never selects changed files, and never stops the server over them", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, installer, pack, damage, selected, start } = yield* setup;
      const { output, sha256 } = yield* pack("one");
      yield* installer.install(output, sha256);
      yield* damage("one");
      expect(yield* selected).toEqual([["one", false]]);
      expect(yield* start()).toEqual({ vault: false, onePassword: true });
      yield* installer.install(output, sha256);
      expect(yield* selected).toEqual([["one", true]]);

      const empty = { T3CODE_SECRET_PROVIDER_PLUGINS: "" };
      expect(yield* start(empty)).toEqual({ vault: undefined, onePassword: true });
      yield* fs.writeFileString(path.join(stateDir, "vault-artifacts/activation.json"), "{");
      expect(yield* start()).toEqual({ vault: undefined, onePassword: true });
    }),
  );

  it.effect("rolls back one vault while another stays damaged", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, installer, pack, packOther, damage, selected } = yield* setup;
      const one = yield* pack("one");
      const two = yield* pack("two");
      const other = yield* packOther("other-one");
      yield* installer.install(one.output, one.sha256);
      yield* installer.install(other.output, other.sha256);
      yield* damage("other-one");
      const updated = yield* installer.install(two.output, two.sha256);
      expect(yield* selected).toEqual([
        ["other-one", false],
        ["two", true],
      ]);

      const restored = yield* installer.rollback();
      expect(restored.unavailable.map((entry) => entry.pluginId)).toEqual([otherId]);
      expect(yield* selected).toEqual([
        ["one", true],
        ["other-one", false],
      ]);
      yield* installer.rollback();
      expect(yield* selected).toEqual([
        ["other-one", false],
        ["two", true],
      ]);

      // Without a readable current selection, nothing shows the vault was already unavailable.
      yield* fs.remove(path.join(stateDir, "vault-artifacts/locks", `${updated.lockSha256}.json`));
      const refused = yield* Effect.flip(installer.rollback());
      expect(refused.problem).toContain(otherId);
    }),
  );

  it.effect("refuses to roll back to a damaged vault that would change or turn on", () =>
    Effect.gen(function* () {
      const { installer, pack, packOther, damage, selected } = yield* setup;
      const one = yield* pack("one");
      const otherOne = yield* packOther("other-one");
      const otherTwo = yield* packOther("other-two");
      yield* installer.install(one.output, one.sha256);
      yield* installer.install(otherOne.output, otherOne.sha256);
      yield* installer.install(otherTwo.output, otherTwo.sha256);
      yield* damage("other-one");
      yield* damage("other-two");
      const changed = yield* Effect.flip(installer.rollback());
      expect(changed.problem).toContain(otherId);

      yield* installer.setEnabled(otherId, false);
      const before = yield* selected;
      const turnedOn = yield* Effect.flip(installer.rollback());
      expect(turnedOn.problem).toContain(otherId);
      expect(yield* selected).toEqual(before);
    }),
  );

  it.effect("rolls back from a selection it cannot read", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, installer, pack, selected } = yield* setup;
      const one = yield* pack("one");
      const two = yield* pack("two");
      yield* installer.install(one.output, one.sha256);
      const { lockSha256 } = yield* installer.install(two.output, two.sha256);
      yield* fs.remove(path.join(stateDir, "vault-artifacts/locks", `${lockSha256}.json`));
      yield* installer.rollback();
      expect(yield* selected).toEqual([["one", true]]);
    }),
  );

  it.effect("refuses a vault type that another plugin owns", () =>
    Effect.gen(function* () {
      const { installer, pack, selected, start } = yield* setup;
      const first = yield* pack("one");
      yield* installer.install(first.output, first.sha256);
      yield* installer.setEnabled(pluginId, false);
      yield* start();
      const other = yield* pack("one", "other/vault");
      const refused = yield* Effect.flip(installer.install(other.output, other.sha256));
      expect(refused.problem).toContain("already owns");
      expect(yield* selected).toEqual([["one", false]]);
    }),
  );
});
