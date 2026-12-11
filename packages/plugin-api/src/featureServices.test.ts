import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeFeaturePluginSelection, type FeaturePluginRelease } from "./featureRelease.ts";
import { validateServerFeaturePluginIdentity } from "./featureServer.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import {
  defineFeatureService,
  implementFeatureService,
  NATIVE_SERVICE_TARGET_REFUSAL,
  validateFeatureServiceImplementations,
} from "./featureServices.ts";

const definition = defineFeatureService({
  id: "example/text",
  version: "1",
  scope: "thread",
  target: "node",
  input: Schema.String,
  output: Schema.Struct({ text: Schema.String }),
  error: Schema.Struct({ reason: Schema.Literal("empty") }),
});
const token = {
  id: definition.id,
  version: definition.version,
  scope: definition.scope,
  target: definition.target,
};
const provided = { localId: "text", token };
const required = { ...provided, providers: ["example/provider"] };
const release = {
  format: 17,
  pluginId: "example/provider",
  releaseId: "provider-v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  providedServices: [provided],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/provider/node/mf-manifest.json",
      expose: "./feature",
    },
  },
} satisfies FeaturePluginRelease;

describe("declared feature services", () => {
  it("accepts services from format 17 onward and requires unique declarations and aliases", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    for (const format of [17, 18, 19, 20]) {
      expect(decode({ ...release, format }).plugins[0]?.release.providedServices).toEqual([
        provided,
      ]);
    }
    expect(() => decode({ ...release, format: 999 })).toThrow(Schema.SchemaError);
    for (const invalid of [
      { ...release, format: 16 },
      { ...release, providedServices: [provided, { ...provided, localId: "duplicate" }] },
      {
        ...release,
        providedServices: [provided, { ...provided, token: { ...token, version: "2" } }],
      },
      { ...release, requiredServices: [required], optionalServices: [required] },
      {
        ...release,
        requiredServices: [{ ...required, providers: ["example/provider", "example/provider"] }],
      },
    ])
      expect(() => decode(invalid)).toThrow(Error);
  });
  it("rejects undeclared implementation nodes and mismatched service contracts before activation", () => {
    const implementation = implementFeatureService({
      localId: "text",
      definition,
      acquire: Effect.succeed((text: string) => Effect.succeed({ text })),
    });
    const admit = (providedServices: ReadonlyArray<unknown>) =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            target: "node",
            activate: Effect.succeed([]),
            providedServices,
          },
        },
        release,
      );
    expect(
      admit([implementation]).providedServices?.map(({ localId, token }) => ({ localId, token })),
    ).toEqual([provided]);
    for (const invalid of [
      { ...implementation, localId: "undeclared" },
      { ...implementation, token: { ...token, version: "2" } },
      { ...implementation, definition: { ...definition, scope: "project" } },
    ])
      expect(() => admit([invalid])).toThrow(Error);
    expect(() => admit([implementation, implementation])).toThrow(Error);
    expect(() => admit([])).toThrow(Error);
  });
  it("keeps native-target services behind the separate native release admission", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    const nativeToken = { ...token, target: "native" as const };
    expect(() =>
      decode({ ...release, providedServices: [{ localId: "text", token: nativeToken }] }),
    ).toThrow(NATIVE_SERVICE_TARGET_REFUSAL);
    expect(() =>
      decode({
        ...release,
        requiredServices: [{ localId: "text", token: nativeToken, providers: ["x"] }],
      }),
    ).toThrow(NATIVE_SERVICE_TARGET_REFUSAL);
  });
  it("requires a provided service to ship an artifact for its own target", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    const webToken = { ...token, target: "web" as const };
    const webArtifact = {
      entry: "https://plugins.example.test/provider/web/mf-manifest.json",
      expose: "./ui",
    };
    expect(
      decode({
        ...release,
        artifacts: { ...release.artifacts, web: webArtifact },
        providedServices: [{ localId: "text", token: webToken }],
      }).plugins[0]?.release.providedServices,
    ).toEqual([{ localId: "text", token: webToken }]);
    expect(() =>
      decode({ ...release, providedServices: [{ localId: "text", token: webToken }] }),
    ).toThrow("A provided service requires an artifact for its own target.");
  });
  it("validates implementations per target so a web host never admits node factories", () => {
    const webDefinition = defineFeatureService({ ...definition, target: "web" });
    const webToken = { ...token, target: "web" as const };
    const webImplementation = implementFeatureService({
      localId: "text",
      definition: webDefinition,
      acquire: Effect.succeed((text: string) => Effect.succeed({ text })),
    });
    const nodeImplementation = implementFeatureService({
      localId: "text",
      definition,
      acquire: Effect.succeed((text: string) => Effect.succeed({ text })),
    });
    const declarations = [{ localId: "text", token: webToken }];
    expect(
      validateFeatureServiceImplementations([webImplementation], declarations, "web").map(
        ({ localId, token }) => ({ localId, token }),
      ),
    ).toEqual(declarations);
    expect(() =>
      validateFeatureServiceImplementations([nodeImplementation], declarations, "web"),
    ).toThrow(Error);
    expect(() =>
      validateFeatureServiceImplementations([webImplementation], declarations, "node"),
    ).toThrow(Error);
  });
});
