import { describe, expect, it } from "vite-plus/test";
import type {
  FeatureServiceDependency,
  FeatureServiceToken,
} from "@t3tools/plugin-api/feature-services";

import { planFeatureDependencies } from "./FeatureDependencyPlan.ts";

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
    });
  });
  it("rejects every cycle member, including optional edges, without blocking unrelated features", () => {
    const result = plan([
      {
        ...provider("a"),
        optionalServices: [dependency(["b"]), dependency(["c"], { localId: "other" })],
      },
      { ...provider("b"), optionalServices: [dependency(["a"])] },
      { ...provider("c"), optionalServices: [dependency(["b"])] },
      { pluginId: "required", requiredServices: [dependency(["a"])] },
      { pluginId: "optional", optionalServices: [dependency(["a"])] },
      { pluginId: "core" },
    ]);
    expect(result.order).toEqual(["core", "optional"]);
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
});
