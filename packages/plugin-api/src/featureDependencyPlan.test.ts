import { describe, expect, it } from "vite-plus/test";
import type { FeatureServiceDependency, FeatureServiceToken } from "./featureServices.ts";

import {
  featureDependencyUnavailableKind,
  planFeatureDependencies,
} from "./featureDependencyPlan.ts";

const token: FeatureServiceToken = {
  id: "example/text",
  version: "1",
  scope: "thread",
  target: "node",
};
const provider = (pluginId: string, providedToken = token) => ({
  pluginId,
  providedServices: [{ localId: "text", token: providedToken }] as const,
});
const dependency = (
  providers: readonly [string, ...string[]],
  patch: Partial<FeatureServiceDependency> = {},
) => ({
  localId: "text",
  token,
  providers,
  ...patch,
});
const plan = (definitions: Parameters<typeof planFeatureDependencies>[0], absent: string[] = []) =>
  planFeatureDependencies(
    definitions,
    new Set(definitions.map(({ pluginId }) => pluginId).filter((id) => !absent.includes(id))),
  );

describe("planFeatureDependencies", () => {
  it("plans providers before consumers in either definition order", () => {
    const definitions: Parameters<typeof planFeatureDependencies>[0] = [
      { pluginId: "a/consumer", requiredServices: [dependency(["z/provider"])] },
      { pluginId: "independent" },
      provider("z/provider"),
    ];
    const result = plan(definitions);
    expect(result).toEqual(plan([...definitions].reverse()));
    expect(result.order).toEqual(
      expect.arrayContaining(["independent", "z/provider", "a/consumer"]),
    );
    expect(result.order.indexOf("z/provider")).toBeLessThan(result.order.indexOf("a/consumer"));
    expect(
      result.plugins.find(({ pluginId }) => pluginId === "a/consumer")?.services[0]?.provider,
    ).toEqual({
      pluginId: "z/provider",
      localId: "text",
    });
  });
  it.each([
    { version: "2" },
    { scope: "project" as const },
    { target: "web" as const },
    { target: "native" as const },
  ])("does not silently substitute an incompatible token %j", (patch) => {
    const result = plan([
      provider("provider", { ...token, ...patch }),
      { pluginId: "required", requiredServices: [dependency(["provider"])] },
      { pluginId: "optional", optionalServices: [dependency(["provider"])] },
    ]);
    expect(result.plugins.find(({ pluginId }) => pluginId === "required")?.unavailable).toBe(
      "missing-service:text",
    );
    expect(
      result.plugins.find(({ pluginId }) => pluginId === "optional")?.services[0]?.provider,
    ).toBeUndefined();
    expect(result.order).toContain("optional");
  });
  it("uses only explicitly permitted providers and rejects ambiguity even for an optional binding", () => {
    const result = plan([
      provider("first"),
      provider("second"),
      { pluginId: "selected", requiredServices: [dependency(["second"])] },
      { pluginId: "ambiguous", optionalServices: [dependency(["first", "second"])] },
      { pluginId: "unpermitted", requiredServices: [dependency(["third"])] },
    ]);
    expect(
      result.plugins.find(({ pluginId }) => pluginId === "selected")?.services[0]?.provider
        ?.pluginId,
    ).toBe("second");
    expect(result.plugins.find(({ pluginId }) => pluginId === "ambiguous")?.unavailable).toBe(
      "ambiguous-service:text",
    );
    expect(result.plugins.find(({ pluginId }) => pluginId === "unpermitted")?.unavailable).toBe(
      "missing-service:text",
    );
  });
  it("propagates unavailable required dependencies while preserving optional absence", () => {
    const result = plan(
      [
        provider("provider"),
        { ...provider("middle"), requiredServices: [dependency(["provider"])] },
        { pluginId: "required", requiredServices: [dependency(["middle"])] },
        { pluginId: "optional", optionalServices: [dependency(["middle"])] },
      ],
      ["provider"],
    );
    expect(result.order).toEqual(["optional"]);
    expect(result.plugins.find(({ pluginId }) => pluginId === "required")?.unavailable).toBe(
      "unavailable-provider:text",
    );
    expect(result.plugins.find(({ pluginId }) => pluginId === "optional")?.services[0]).toEqual({
      localId: "text",
      token,
      required: false,
      matches: ["middle"],
      cyclic: false,
    });
  });
  it("preserves ambiguity across missing services and only counts admitted web providers", () => {
    const web = { ...token, target: "web" as const };
    const choice = dependency(["first", "second"], { token: web });
    const missing = dependency(["absent"], { localId: "other", token: web });
    const providers = [provider("first", web), provider("second", web)];
    const consumer = { pluginId: "consumer", requiredServices: [choice, missing] } as const;
    const admitted = new Set(["consumer", "first", "second"]);
    const result = planFeatureDependencies([...providers, consumer], admitted, "web");
    expect(result.plugins[0]?.unavailable).toBe("ambiguous-service:text");
    expect(result.plugins[0]?.services).toMatchObject([
      { localId: "other", matches: [] },
      { localId: "text", matches: ["first", "second"] },
    ]);
    expect(
      planFeatureDependencies(
        [...providers, { ...consumer, requiredServices: [missing, choice] }],
        admitted,
        "web",
      ),
    ).toEqual(result);
    const filtered = planFeatureDependencies(
      [...providers, { ...consumer, requiredServices: [choice] }],
      new Set(["consumer", "first"]),
      "web",
    );
    expect(filtered.order).toEqual(["first", "consumer"]);
    expect(filtered.plugins[0]?.services[0]).toMatchObject({ matches: ["first"] });
    expect(filtered.plugins[0]?.services[0]?.provider?.pluginId).toBe("first");
  });
  it("rejects every cycle member, including optional edges, without blocking unrelated features", () => {
    const result = plan([
      {
        ...provider("a"),
        optionalServices: [
          dependency(["b"]),
          dependency(["c"], { localId: "other" }),
          dependency(["core"], { localId: "independent" }),
        ],
      },
      { ...provider("b"), optionalServices: [dependency(["a"])] },
      { ...provider("c"), optionalServices: [dependency(["b"])] },
      { pluginId: "required", requiredServices: [dependency(["a"])] },
      { pluginId: "optional", optionalServices: [dependency(["a"])] },
      { pluginId: "core" },
    ]);
    expect(result.order).toEqual(["core", "optional"]);
    expect(result.plugins[0]?.services).toMatchObject([
      { localId: "independent", cyclic: false },
      { localId: "other", cyclic: true },
      { localId: "text", cyclic: true },
    ]);
    for (const id of ["a", "b", "c"])
      expect(result.plugins.find(({ pluginId }) => pluginId === id)?.unavailable).toBe(
        "dependency-cycle",
      );
    expect(result.plugins.find(({ pluginId }) => pluginId === "required")?.unavailable).toBe(
      "unavailable-provider:text",
    );
  });
  it("rejects a plugin that depends on its own service", () => {
    expect(
      plan([{ ...provider("self"), requiredServices: [dependency(["self"])] }]).plugins[0]
        ?.unavailable,
    ).toBe("dependency-cycle");
  });
  it("plans a web target so only web providers satisfy web dependencies", () => {
    const webToken = { ...token, target: "web" as const };
    const result = planFeatureDependencies(
      [
        provider("node/provider"),
        provider("web/provider", webToken),
        {
          pluginId: "web/consumer",
          requiredServices: [dependency(["node/provider"], { token: webToken })],
        },
        {
          pluginId: "web/satisfied",
          requiredServices: [dependency(["web/provider"], { token: webToken })],
        },
      ],
      new Set(["node/provider", "web/provider", "web/consumer", "web/satisfied"]),
      "web",
    );
    expect(result.plugins.find(({ pluginId }) => pluginId === "web/consumer")?.unavailable).toBe(
      "missing-service:text",
    );
    expect(
      result.plugins.find(({ pluginId }) => pluginId === "web/satisfied")?.services[0]?.provider,
    ).toEqual({ pluginId: "web/provider", localId: "text" });
    expect(result.order.indexOf("web/provider")).toBeLessThan(
      result.order.indexOf("web/satisfied"),
    );
    expect(result.plugins.find(({ pluginId }) => pluginId === "node/provider")?.services).toEqual(
      [],
    );
  });

  it("does not require or expose a browser dependency during Node activation", () => {
    const browser = dependency(["web/provider"], { token: { ...token, target: "web" } });
    const result = plan([{ pluginId: "consumer", requiredServices: [browser] }]);
    expect(result.order).toEqual(["consumer"]);
    expect(result.plugins[0]?.services).toEqual([]);
  });
  it("classifies unavailability reasons without exposing template details", () => {
    expect(featureDependencyUnavailableKind("definition-unavailable")).toBe(
      "definition-unavailable",
    );
    expect(featureDependencyUnavailableKind("dependency-cycle")).toBe("dependency-cycle");
    expect(featureDependencyUnavailableKind("ambiguous-service:label")).toBe("ambiguous-service");
    expect(featureDependencyUnavailableKind("missing-service:label")).toBe("missing-service");
    expect(featureDependencyUnavailableKind("unavailable-provider:label")).toBe(
      "unavailable-provider",
    );
  });
});
