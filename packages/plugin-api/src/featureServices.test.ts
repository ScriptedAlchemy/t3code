import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeFeaturePluginSelection } from "./featureRelease.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import {
  FeatureServiceError,
  defineFeatureService,
  implementFeatureService,
  resolveFeatureService,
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
};

describe("declared feature services", () => {
  it("requires format 17 and unique owned declarations and dependency aliases", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(release).plugins[0]?.release.providedServices).toEqual([provided]);
    expect(() => decode({ ...release, format: 18 })).toThrow(Schema.SchemaError);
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
    expect(validateFeatureServiceImplementations([implementation], [provided])).toHaveLength(1);
    // A declared domain error codec stays intact when a nested binding can also fail at the host boundary.
    const composed = implementFeatureService({
      localId: "text",
      definition,
      acquire: Effect.gen(function* () {
        const dependency = yield* resolveFeatureService("source", definition);
        if (dependency.status === "absent")
          return yield* new FeatureServiceError({ reason: "unavailable" });
        return (input: typeof definition.input.Type) => dependency.invoke(input);
      }),
    });
    expect(validateFeatureServiceImplementations([composed], [provided])).toHaveLength(1);
    for (const invalid of [
      { ...implementation, localId: "undeclared" },
      { ...implementation, token: { ...token, version: "2" } },
      { ...implementation, definition: { ...definition, scope: "project" } },
    ])
      expect(() => validateFeatureServiceImplementations([invalid], [provided])).toThrow();
    expect(() => validateFeatureServiceImplementations([implementation], undefined)).toThrow();
    expect(() => validateFeatureServiceImplementations(undefined, [provided])).toThrow();
  });
});
