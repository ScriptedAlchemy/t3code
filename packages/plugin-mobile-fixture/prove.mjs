import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { createInstance } from "@module-federation/runtime";
import * as featureServices from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import React from "react";
import { nativeFederationShares } from "../../scripts/lib/native-federation-shares.cjs";

const platform = process.argv[2];
NodeAssert.ok(platform === "ios" || platform === "android", "Pass ios or android");
const root = NodePath.resolve(process.argv[3] ?? "dist", platform);
const base = `http://fixture.invalid/${platform}/`;
const manifestUrl = `${base}mf-manifest.json`;
const name = "t3NativeFixture";
const manifestText = await NodeFSP.readFile(NodePath.join(root, "mf-manifest.json"), "utf8");
const manifest = JSON.parse(manifestText);
NodeAssert.equal(manifest.name, name);
NodeAssert.deepEqual(manifest.exposes.flatMap((item) => item.assets.js.sync).sort(), [
  "exposed/component.bundle",
  "exposed/service.bundle",
]);

const shareConfig = nativeFederationShares(NodeModule.createRequire(import.meta.url));
const hostModules = {
  react: { ...React, useState: (value) => [value] },
  "react-native": { Text: "NativeText" },
  "react-native/Libraries/Network/RCTNetworking": {},
  "effect/Effect": Effect,
  "effect/Schema": Schema,
  "@t3tools/plugin-api/feature-services": featureServices,
};
const shared = Object.fromEntries(
  Object.entries(hostModules).map(([key, module]) => {
    const { version, ...config } = shareConfig[key] ?? shareConfig["react-native"];
    return [key, { version, shareConfig: config, get: () => () => module }];
  }),
);

const context = NodeVM.createContext({
  console,
  URL,
  URLSearchParams,
  setTimeout,
  clearTimeout,
  Response,
  __METRO_GLOBAL_PREFIX__: "t3NativeProofHost",
  __DEV__: true,
  __EARLY_SHARED__: ["host-share"],
});
const loaded = new Set();
async function evaluateBundle(url) {
  NodeAssert.ok(url.startsWith(base));
  const { pathname } = new URL(url);
  const file = pathname.slice(platform.length + 2);
  NodeAssert.ok(
    file === "remoteEntry.bundle" || /^exposed\/(component|service)\.bundle$/.test(file),
    `Unexpected fixture path ${file}`,
  );
  NodeVM.runInContext(await NodeFSP.readFile(NodePath.join(root, file), "utf8"), context, {
    filename: file,
  });
  loaded.add(file);
}

const host = createInstance({
  name: "t3NativeProofHost",
  remotes: [{ name, entry: manifestUrl }],
  shared,
  shareStrategy: "loaded-first",
  plugins: [
    {
      name: "headless-metro",
      fetch: async (url) => {
        NodeAssert.equal(url, manifestUrl);
        return new Response(manifestText, { headers: { "content-type": "application/json" } });
      },
      loadEntry: async ({ remoteInfo }) => {
        await evaluateBundle(remoteInfo.entry);
        const native = context.__FEDERATION__.__NATIVE__;
        native[name].origin = remoteInfo.entry;
        native.__CACHE__ = (_fallback, url) => evaluateBundle(url);
        NodeAssert.equal(typeof native[name].exports.init, "function");
        NodeAssert.equal(typeof native[name].exports.get, "function");
        return native[name].exports;
      },
      generatePreloadAssets: async () => ({
        cssAssets: [],
        jsAssetsWithoutEntry: [],
        entryAssets: [],
      }),
    },
  ],
});

const [{ default: Component }, { featureService }] = await Promise.all([
  host.loadRemote(`${name}/component`),
  host.loadRemote(`${name}/service`),
]);
const element = Component();
NodeAssert.equal(element.type, "NativeText");
NodeAssert.equal(element.props.children, "Hello from a federated remote");

NodeAssert.equal(featureService.token.target, "native");
NodeAssert.equal(featureService.definition.input, Schema.String);
NodeAssert.equal(featureService.definition.output, Schema.String);
const result = await Effect.runPromise(
  Effect.scoped(Effect.flatMap(featureService.acquire, (invoke) => invoke("T3 Code"))),
);
NodeAssert.equal(result, "Hello, T3 Code!");
NodeAssert.equal(
  context.__METRO_GLOBAL_PREFIX__,
  "t3NativeProofHost",
  "remote changed the host prefix",
);
NodeAssert.equal(context.__DEV__, true, "remote changed the host dev flag");
NodeAssert.deepEqual(
  context.__EARLY_SHARED__,
  ["host-share"],
  "remote changed the host share list",
);
NodeAssert.deepEqual([...loaded].sort(), [
  "exposed/component.bundle",
  "exposed/service.bundle",
  "remoteEntry.bundle",
]);
console.log(`${platform}: manifest, container init/get, React component and native service passed`);
