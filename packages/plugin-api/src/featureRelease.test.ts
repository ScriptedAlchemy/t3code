import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { defineFeatureOperation } from "./feature.ts";
import {
  decodeFeaturePluginSelection,
  type FeaturePluginRelease,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "./featureRelease.ts";
import {
  implementFeatureOperation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "./featureServer.ts";
import type { FeatureStateDeclaration, FeatureStateImplementation } from "./featureState.ts";

const operation = defineFeatureOperation({
  localId: "summary",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});

const release: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/thread-context",
  releaseId: "v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [{ localId: "summary", version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "append", kind: "toolbar", order: 0 }],
  artifacts: {
    node: { entry: "https://plugins.example/node/mf-manifest.json", expose: "./feature" },
    web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" },
  },
};

describe("paired feature release admission", () => {
  it("requires the state manifest format before loading while preserving the UI contract", () => {
    const state: FeatureStateDeclaration = {
      scope: "environment",
      namespace: "thread-context",
      schemaVersion: 1,
      minimumReaderVersion: 1,
      migrations: [{ id: "initialize", checksum: "a".repeat(64), fromVersion: 0, toVersion: 1 }],
    };
    const stateful: FeaturePluginRelease = { ...release, format: 2, state };
    const selection = { format: 1, plugins: [{ enabled: true, release: stateful }] };
    expect(decodeFeaturePluginSelection(selection)).toEqual(selection);
    expect(toFeatureUiRelease(stateful)).toEqual({
      format: 1,
      pluginId: "example/thread-context",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: [{ localId: "append", kind: "toolbar", order: 0 }],
      artifacts: { web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" } },
    });
    for (const invalid of [
      { ...release, state },
      { ...release, format: 2 as const },
    ]) {
      expect(() => validateFeatureReleaseCompatibility(invalid, release)).toThrow();
      expect(() =>
        decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: invalid }] }),
      ).toThrow();
    }
    for (const invalid of [
      { minimumReaderVersion: 2 },
      { schemaVersion: 2 },
      { migrations: [{ ...state.migrations[0], fromVersion: 1 }] },
      { migrations: [{ ...state.migrations[0], checksum: "unversioned" }] },
    ]) {
      expect(() =>
        decodeFeaturePluginSelection({
          format: 1,
          plugins: [{ enabled: true, release: { ...stateful, state: { ...state, ...invalid } } }],
        }),
      ).toThrow();
    }
    const implementation: FeatureStateImplementation = {
      declaration: state,
      schema: Schema.Struct({ label: Schema.String }),
      migrations: state.migrations.map((migration) => ({
        ...migration,
        migrate: () => Effect.succeed({ label: "Project" }),
      })),
    };
    const featurePlugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      state: implementation,
      activate: Effect.succeed([]),
    };
    expect(
      validateServerFeaturePluginIdentity({ featurePlugin }, stateful).state?.declaration,
    ).toEqual(state);
    expect(() => validateServerFeaturePluginIdentity({ featurePlugin }, release)).toThrow();
    expect(() =>
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, state: undefined } },
        stateful,
      ),
    ).toThrow();
    for (const field of ["id", "checksum"] as const) {
      expect(() =>
        validateServerFeaturePluginIdentity(
          {
            featurePlugin: {
              ...featurePlugin,
              state: {
                ...implementation,
                migrations: [
                  {
                    ...implementation.migrations[0],
                    [field]: field === "id" ? "changed" : "b".repeat(64),
                  },
                ],
              },
            },
          },
          stateful,
        ),
      ).toThrow();
    }
  });

  it("admits a feature without provider ownership and composes its existing UI declarations", () => {
    const selection = { format: 1, plugins: [{ enabled: true, release }] };
    expect(decodeFeaturePluginSelection(selection)).toEqual(selection);
    expect(toFeatureUiRelease(release)).toEqual({
      format: 1,
      pluginId: "example/thread-context",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: [{ localId: "append", kind: "toolbar", order: 0 }],
      artifacts: { web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" } },
    });
    expect(() => validateFeatureReleaseCompatibility(release, release)).not.toThrow();
    for (const field of ["hostApiVersion", "effectVersion"] as const) {
      expect(() =>
        validateFeatureReleaseCompatibility({ ...release, [field]: "incompatible" }, release),
      ).toThrow();
    }
  });

  it.each([
    { operations: [] },
    { operations: [release.operations[0], release.operations[0]] },
    { operations: [{ ...release.operations[0], access: "write" }] },
    { operations: [{ ...release.operations[0], scope: "environment" }] },
    { operations: [{ ...release.operations[0], scope: "project" }] },
    { projectWorkers: [{ localId: "index", version: 1 }] },
    { operations: [{ ...release.operations[0], localId: "../summary" }] },
    { operations: [{ ...release.operations[0], version: "" }] },
    { contributions: [release.contributions[0], release.contributions[0]] },
    { artifacts: { web: release.artifacts.web } },
  ])("rejects invalid ownership and unsupported access before loading: %j", (invalid) => {
    expect(() =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: { ...release, ...invalid } }],
      }),
    ).toThrow();
  });

  it("requires the manifest format for each evidence version", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    const evidenceRelease = { ...release, format: 22, evidence: { version: "1" } };
    expect(decode(evidenceRelease).plugins[0]?.release).toEqual(evidenceRelease);
    expect(() => decode({ ...evidenceRelease, format: 21 })).toThrow("format 22");
    expect(decode(release).plugins[0]?.release.evidence).toBeUndefined();
    const canonical = { ...evidenceRelease, format: 28, evidence: { version: "2" } };
    expect(decode(canonical).plugins[0]?.release.evidence?.version).toBe("2");
    expect(() => decode({ ...canonical, format: 27 })).toThrow("format 28");
    const worker = { localId: "index", version: 1, evidence: { version: "1" } };
    expect(
      decode({ ...canonical, projectWorkers: [worker] }).plugins[0]?.release.projectWorkers,
    ).toEqual([worker]);
    expect(() => decode({ ...evidenceRelease, format: 27, projectWorkers: [worker] })).toThrow(
      "format 28",
    );
    const execution = { ...canonical, format: 29, evidence: { version: "3" } };
    expect(decode(execution).plugins[0]?.release.evidence?.version).toBe("3");
    expect(() => decode({ ...execution, format: 28 })).toThrow("format 29");
    const executionWorker = { ...worker, evidence: { version: "2" } };
    expect(
      decode({ ...execution, projectWorkers: [executionWorker] }).plugins[0]?.release
        .projectWorkers,
    ).toEqual([executionWorker]);
    expect(() => decode({ ...canonical, projectWorkers: [executionWorker] })).toThrow("format 29");
    const openIssues = { ...execution, evidence: { version: "3", openIssues: true } };
    expect(decode(openIssues).plugins[0]?.release.evidence).toEqual(openIssues.evidence);
    expect(() => decode({ ...canonical, evidence: { version: "2", openIssues: true } })).toThrow(
      "version 3",
    );
  });

  it("bounds services, contexts and thread kinds across the whole selection", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);
    const token = (id: string) => ({ id, version: "1", scope: "thread", target: "node" }) as const;
    const plugin = (
      index: number,
      counts: {
        provided?: number;
        required?: number;
        optional?: number;
        contexts?: number;
        threadKinds?: number;
      },
    ) => {
      const dependencies = (prefix: string, count = 0) =>
        count === 0
          ? {}
          : {
              [`${prefix}Services`]: ids(count).map((id) => ({
                localId: `${prefix}-${id}`,
                token: token(`dep-${id}`),
                providers: ["example/provider"],
              })),
            };
      return {
        enabled: true,
        release: {
          ...release,
          format: 29,
          pluginId: `example/feature-${index}`,
          operations: [],
          contributions: [],
          artifacts: { node: release.artifacts.node },
          ...(counts.provided && {
            providedServices: ids(counts.provided).map((id) => ({
              localId: id,
              token: token(`provided-${id}`),
            })),
          }),
          ...dependencies("required", counts.required),
          ...dependencies("optional", counts.optional),
          ...(counts.contexts && {
            contexts: ids(counts.contexts).map((localId) => ({
              localId,
              version: 1,
              order: 0,
              policy: "optional",
              maxTokens: 100,
              phases: ["start"],
            })),
          }),
          ...(counts.threadKinds && {
            threadKinds: ids(counts.threadKinds).map((localId) => ({
              localId,
              contractVersion: "1",
              configVersion: 1,
              routing: { type: "builtin", localId: "chat", contractVersion: "1" },
              continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
            })),
          }),
        },
      };
    };
    const decode = (plugins: ReadonlyArray<ReturnType<typeof plugin>>) =>
      decodeFeaturePluginSelection({ format: 1, plugins });
    const full = { provided: 32, required: 32, optional: 32 };
    const services = [plugin(0, full), plugin(1, full), plugin(2, { ...full, optional: 0 })];
    expect(decode(services).plugins).toHaveLength(3);
    expect(() => decode([...services.slice(0, 2), plugin(2, { ...full, optional: 1 })])).toThrow(
      "declared service limit",
    );
    for (const [field, limit] of [
      ["contexts", "context contributor limit"],
      ["threadKinds", "thread kind limit"],
    ] as const) {
      const withinLimit = [0, 1, 2, 3].map((index) => plugin(index, { [field]: 32 }));
      expect(decode(withinLimit).plugins).toHaveLength(4);
      expect(() => decode([...withinLimit, plugin(4, { [field]: 1 })])).toThrow(limit);
    }
  });

  it("reserves a plugin identity even while its selected release is disabled", () => {
    expect(() =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          { enabled: false, release },
          { enabled: true, release: { ...release, releaseId: "v2" } },
        ],
      }),
    ).toThrow();
  });

  it("admits only the selected module identity and declared operation handlers", () => {
    const handler = implementFeatureOperation(operation, () => Effect.succeed("summary"));
    const featurePlugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: Effect.succeed([handler]),
    };
    validateServerFeaturePluginIdentity({ featurePlugin }, release);
    expect(() => validateFeatureOperationHandlers([handler], release)).not.toThrow();
    for (const invalid of [
      { releaseId: "v2" },
      { pluginId: "other/context" },
      { hostApiVersion: "2" },
      { target: "web" },
      { activate: () => [] },
    ]) {
      expect(() =>
        validateServerFeaturePluginIdentity(
          { featurePlugin: { ...featurePlugin, ...invalid } },
          release,
        ),
      ).toThrow();
    }
    for (const handlers of [
      [],
      [handler, handler],
      [{ ...handler, definition: { ...operation, version: "2" } }],
      [{ ...handler, definition: { ...operation, localId: "hidden" } }],
      [{ ...handler, definition: { ...operation, output: {} } }],
      [{ ...handler, handle: "not callable" }],
    ]) {
      expect(() => validateFeatureOperationHandlers(handlers, release)).toThrow();
    }
  });
});
