import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { defineFeatureOperation } from "./feature.ts";
import {
  decodeFeaturePluginSelection,
  featureOperationCatalog,
  FeatureToolDeclaration,
  type FeaturePluginRelease,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "./featureRelease.ts";
import {
  FeatureInvocation,
  implementFeatureOperation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "./featureServer.ts";
import type { FeatureStateDeclaration, FeatureStateImplementation } from "./featureState.ts";
import { defineFeatureDomainCommand, type FeatureDomainImplementation } from "./featureDomain.ts";
import * as Result from "effect/Result";

const operation = defineFeatureOperation({
  localId: "summary",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});

it("keeps project reads out of the catalog decoded by thread-only clients", () => {
  const projectRead = defineFeatureOperation({
    ...operation,
    localId: "project-summary",
    scope: "project",
  });
  expect(featureOperationCatalog([operation, projectRead])).toEqual({
    operations: [{ localId: "summary", version: "1", scope: "thread", access: "read" }],
    projectOperations: [
      { localId: "project-summary", version: "1", scope: "project", access: "read" },
    ],
  });
  const threadHandler = () =>
    Effect.map(FeatureInvocation, (invocation) => invocation.scope.threadId);
  implementFeatureOperation(operation, threadHandler);
  type ProjectHandler = Parameters<
    typeof implementFeatureOperation<unknown, string, never, typeof projectRead.scope>
  >[1];
  expectTypeOf(threadHandler).not.toExtend<ProjectHandler>();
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
  it("admits peer and descendant reads only for JSON tools backed by thread reads", () => {
    const tool = {
      localId: "summary",
      operationId: "summary",
      access: "read",
      title: "Read summary",
      description: "Read the stored thread summary.",
    } as const;
    const decode = (
      declaration: unknown,
      operations: FeaturePluginRelease["operations"] = release.operations,
    ) =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          { enabled: true, release: { ...release, format: 4, operations, tools: [declaration] } },
        ],
      }).plugins[0]?.release.tools;
    expect(decode(tool)).toEqual([tool]);
    const linked = { ...tool, linkedEnvironments: true } as const;
    expect(decode(linked)).toEqual([linked]);
    expect(() => decode(linked, [{ ...operation, scope: "project" }])).toThrow(
      "unavailable operation",
    );
    expect(() => decode({ ...linked, resultMedia: "preview-observation" })).toThrow();
    expect(() => decode({ ...linked, linkedEnvironments: false })).toThrow();
    const descendant = { ...tool, descendantRead: true } as const;
    expect(decode(descendant)).toEqual([descendant]);
    expect(decode({ ...linked, descendantRead: true })).toEqual([
      { ...linked, descendantRead: true },
    ]);
    expect(() => decode({ ...tool, descendantRead: false })).toThrow();
    expect(() => decode({ ...descendant, resultMedia: "preview-observation" })).toThrow();

    const command = {
      localId: "record",
      title: "Record decision",
      description: "Record a decision on the thread.",
      access: "command",
      effects: "data",
      domainId: "decisions",
      commandId: "record",
      commandVersion: "1",
    } as const;
    const decodeTool = Schema.decodeUnknownSync(FeatureToolDeclaration);
    expect(decodeTool(command)).toEqual(command);
    expect(() => decodeTool({ ...command, linkedEnvironments: true })).toThrow();
    expect(() => decodeTool({ ...command, descendantRead: true })).toThrow();
  });

  it("requires format 22 for canonical host evidence while retaining older manifests", () => {
    const evidenceRelease = {
      ...release,
      format: 22 as const,
      evidence: { version: "1" as const },
    };
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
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
  });
  it("requires format 26 before admitting sidebar collection behavior", () => {
    const collectionRelease = {
      ...release,
      format: 26 as const,
      contributions: [
        {
          localId: "collection",
          kind: "sidebar.collection" as const,
          fields: ["visibility", "order"] as const,
          order: 0,
        },
      ],
    };
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(collectionRelease).plugins[0]?.release).toEqual(collectionRelease);
    expect(() => decode({ ...collectionRelease, format: 24 })).toThrow("format 26");
  });
  it("requires format 19 for a composer context codec so older hosts reject it", () => {
    const codecRelease = {
      ...release,
      format: 19 as const,
      contributions: [
        { localId: "excerpt", kind: "composer.context.codec" as const, order: 0, schemaVersion: 1 },
      ],
    };
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(codecRelease).plugins[0]?.release).toEqual(codecRelease);
    expect(() => decode({ ...codecRelease, format: 17 })).toThrow("format 19");
  });
  it("admits a Node-only preview at format 16 and binds its exact implementation", () => {
    const declaration = { localId: "screen", version: "1", title: "Screen" };
    const previewRelease = {
      ...release,
      format: 16,
      operations: [],
      contributions: [],
      previews: [declaration],
      artifacts: { node: release.artifacts.node },
    } satisfies FeaturePluginRelease;
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(previewRelease).plugins[0]?.release).toEqual(previewRelease);
    const plugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: Effect.succeed([]),
      previews: [{ declaration, capture: () => Effect.die("Unused admission fixture") }],
    };
    expect(
      validateServerFeaturePluginIdentity({ featurePlugin: plugin }, previewRelease).previews,
    ).toHaveLength(1);
    for (const invalid of [
      { ...previewRelease, format: 15 },
      { ...previewRelease, previews: [declaration, declaration] },
    ])
      expect(() => decode(invalid)).toThrow();
    for (const previews of [
      [],
      [{ ...plugin.previews[0], declaration: { ...declaration, version: "2" } }],
      [{ declaration, capture: null }],
    ])
      expect(() =>
        validateServerFeaturePluginIdentity(
          { featurePlugin: { ...plugin, previews } },
          previewRelease,
        ),
      ).toThrow();
  });

  it("requires an explicit selection version and an enabled compatible distribution default", () => {
    const kind = {
      localId: "review",
      contractVersion: "1",
      configVersion: 1,
      routing: { type: "builtin", localId: "chat", contractVersion: "1" },
      continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
    } as const;
    const policy = { ...release, format: 7, threadKinds: [kind] };
    const selected = {
      kind: { pluginId: policy.pluginId, localId: kind.localId, contractVersion: "1" },
      configVersion: 1,
      config: { label: "Distribution review" },
    };
    const selection = {
      format: 2,
      plugins: [{ enabled: true, release: policy }],
      defaultThreadPolicySelection: selected,
    };
    expect(decodeFeaturePluginSelection(selection)).toEqual(selection);
    for (const invalid of [
      { ...selection, format: 1 },
      { ...selection, plugins: [] },
      { ...selection, plugins: [{ enabled: false, release: policy }] },
      { ...selection, defaultThreadPolicySelection: { ...selected, configVersion: 2 } },
      {
        ...selection,
        defaultThreadPolicySelection: {
          ...selected,
          kind: { ...selected.kind, contractVersion: "2" },
        },
      },
    ])
      expect(() => decodeFeaturePluginSelection(invalid)).toThrow();
  });

  it("accepts the built-in distribution default without a plugin release", () => {
    const input = {
      format: 2,
      plugins: [],
      defaultThreadPolicySelection: {
        kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
        configVersion: 1,
        config: {},
      },
    };
    expect(decodeFeaturePluginSelection(input)).toEqual(input);
    expect(() =>
      decodeFeaturePluginSelection({
        ...input,
        defaultThreadPolicySelection: {
          ...input.defaultThreadPolicySelection,
          config: { label: "Unsupported" },
        },
      }),
    ).toThrow();
  });

  it("binds resumable feeds and packaged resources to a format-5 release", () => {
    const domain = {
      localId: "index",
      stateVersion: 1,
      commands: [{ localId: "start", version: "1" }],
      events: [],
      tasks: [],
    } as const;
    const subscription = { localId: "progress", version: "1", domainId: domain.localId };
    const resource = {
      localId: "index-source",
      kind: "node-script",
      path: "helpers/index.mjs",
      sha256: "a".repeat(64),
      platforms: ["linux"],
      architectures: ["x64"],
      maxInputBytes: 1024,
      maxOutputBytes: 1024,
      timeoutMs: 1000,
    } as const;
    const extended = {
      ...release,
      format: 5,
      domains: [domain],
      subscriptions: [subscription],
      resources: [resource],
    } satisfies FeaturePluginRelease;
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(extended).plugins[0]?.release).toEqual(extended);
    for (const invalid of [
      { ...extended, format: 4 },
      { ...extended, subscriptions: [subscription, subscription] },
      { ...extended, subscriptions: [{ ...subscription, domainId: "missing" }] },
      { ...extended, resources: [resource, resource] },
      { ...extended, resources: [{ ...resource, path: "../escape.mjs" }] },
      { ...extended, resources: [{ ...resource, path: "/absolute.mjs" }] },
      { ...extended, resources: [{ ...resource, sha256: "unverified" }] },
      { ...extended, resources: [{ ...resource, timeoutMs: 30_001 }] },
      { ...extended, resources: [{ ...resource, maxOutputBytes: 65_537 }] },
    ]) {
      expect(() => decode(invalid)).toThrow();
    }
  });

  it("binds format-4 tools and finalizations to declared operations and exact task versions", () => {
    const domain = {
      localId: "scores",
      stateVersion: 1,
      commands: [{ localId: "clear", version: "1" }],
      events: [],
      tasks: [
        {
          localId: "score",
          version: 1,
          lane: "maintenance",
          recovery: "replay-safe",
          maxAttempts: 1,
          timeoutMs: 1_000,
          retryDelayMs: 0,
        },
      ],
    } as const;
    const tool = {
      localId: "summary",
      operationId: "summary",
      title: "Read summary",
      description: "Read the saved summary for a thread.",
      access: "read",
    } as const;
    const finalization = {
      localId: "score",
      version: 1,
      phase: "checkpoint-ready",
      domainId: domain.localId,
      taskId: "score",
      taskVersion: 1,
      statuses: ["completed"],
    } as const;
    const extended = {
      ...release,
      format: 4,
      domains: [domain],
      tools: [tool],
      finalizations: [finalization],
    } satisfies FeaturePluginRelease;
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(extended).plugins[0]?.release).toEqual(extended);
    for (const invalid of [
      { ...extended, format: 3 },
      { ...extended, tools: [tool, tool] },
      { ...extended, tools: [{ ...tool, operationId: "clear" }] },
      { ...extended, tools: [{ ...tool, access: "operate" }] },
      { ...extended, finalizations: [finalization, finalization] },
      { ...extended, finalizations: [{ ...finalization, domainId: "other" }] },
      { ...extended, finalizations: [{ ...finalization, taskVersion: 2 }] },
      { ...extended, finalizations: [{ ...finalization, statuses: ["completed", "completed"] }] },
    ]) {
      expect(() => decode(invalid)).toThrow();
    }
    const commandTool = {
      localId: "record",
      access: "command",
      domainId: domain.localId,
      commandId: domain.commands[0]!.localId,
      commandVersion: domain.commands[0]!.version,
      effects: "data",
      title: "Record result",
      description: "Record a result in the feature domain.",
    } as const;
    const writable = {
      ...extended,
      format: 24,
      tools: [tool, commandTool],
    } satisfies FeaturePluginRelease;
    expect(decode(writable).plugins[0]?.release).toEqual(writable);
    for (const invalid of [
      { ...writable, format: 21 },
      { ...writable, tools: [{ ...commandTool, domainId: "missing" }] },
      { ...writable, tools: [{ ...commandTool, commandVersion: "2" }] },
      { ...writable, tools: [commandTool, { ...tool, localId: commandTool.localId }] },
    ])
      expect(() => decode(invalid)).toThrow();
  });

  it("requires the domain manifest format and exact versioned server capabilities", () => {
    const declaration = {
      localId: "counter",
      stateVersion: 1,
      commands: [{ localId: "record", version: "1" }],
      events: [],
      tasks: [],
    } as const;
    const domain: FeatureDomainImplementation = {
      declaration,
      state: Schema.Struct({ count: Schema.Int }),
      initialState: { count: 0 },
      commands: [
        defineFeatureDomainCommand({
          localId: "record",
          version: "1",
          input: Schema.Struct({}),
          output: Schema.Null,
          error: Schema.Never,
          decide: () =>
            Result.succeed({
              state: { count: 1 },
              events: [],
              intents: [],
              jobs: [],
              result: null,
            }),
        }),
      ],
      events: [],
      tasks: [],
    };
    const task = {
      localId: "task",
      version: 1,
      lane: "maintenance",
      recovery: "replay-safe",
      maxAttempts: 1,
      timeoutMs: 30_000,
      retryDelayMs: 0,
    } as const;
    const transactional: FeaturePluginRelease = { ...release, format: 3, domains: [declaration] };
    const featurePlugin = {
      ...release,
      target: "node",
      domains: [domain],
      activate: Effect.succeed([]),
    };
    expect(
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: transactional }],
      }).plugins[0]?.release.domains,
    ).toEqual([declaration]);
    expect(
      validateServerFeaturePluginIdentity({ featurePlugin }, transactional).domains?.map(
        ({ declaration }) => declaration,
      ),
    ).toEqual([
      {
        localId: "counter",
        stateVersion: 1,
        commands: [{ localId: "record", version: "1" }],
        events: [],
        tasks: [],
      },
    ]);
    expect(
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...transactional,
              domains: [{ ...declaration, tasks: [task] }],
            },
          },
        ],
      }).plugins[0]?.release.domains?.[0]?.tasks,
    ).toEqual([task]);
    const scheduled = {
      ...task,
      lane: "turn" as const,
      resourceClass: "cpu" as const,
      coalescing: "latest" as const,
      cancellation: "root" as const,
      sources: "domain-revisions" as const,
    };
    expect(
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...transactional,
              format: 20,
              domains: [{ ...declaration, tasks: [scheduled] }],
            },
          },
        ],
      }).plugins[0]?.release.domains?.[0]?.tasks,
    ).toEqual([scheduled]);
    expect(() =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...transactional,
              format: 17,
              domains: [{ ...declaration, tasks: [scheduled] }],
            },
          },
        ],
      }),
    ).toThrow(/format 20/);
    for (const invalid of [
      { ...release, domains: [declaration] },
      { ...release, format: 3 },
      { ...transactional, domains: [declaration, declaration] },
      {
        ...transactional,
        domains: [{ ...declaration, commands: [...declaration.commands, ...declaration.commands] }],
      },
      ...[
        { ...task, maxAttempts: 0 },
        { ...task, timeoutMs: 30_001 },
      ].map((invalidTask) => ({
        ...transactional,
        domains: [{ ...declaration, tasks: [invalidTask] }],
      })),
    ]) {
      expect(() =>
        decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: invalid }] }),
      ).toThrow();
    }
    for (const invalid of [
      { ...featurePlugin, domains: undefined },
      { ...featurePlugin, domains: [{ ...domain, commands: [] }] },
      {
        ...featurePlugin,
        domains: [{ ...domain, declaration: { ...declaration, stateVersion: 2 } }],
      },
    ])
      expect(() =>
        validateServerFeaturePluginIdentity({ featurePlugin: invalid }, transactional),
      ).toThrow();
    expect(() => validateServerFeaturePluginIdentity({ featurePlugin }, release)).toThrow();
  });

  it("binds a complete mutable migration history before activating format 20", () => {
    const migration = {
      id: "label-v2",
      checksum: "a".repeat(64),
      fromVersion: 1,
      toVersion: 2,
    };
    const declaration = {
      localId: "labels",
      stateVersion: 2,
      commands: [{ localId: "clear", version: "1" }],
      events: [],
      tasks: [],
      migrations: [migration],
    };
    const selected = { ...release, format: 20, domains: [declaration] } as const;
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    expect(decode(selected).plugins[0]?.release).toEqual(selected);
    for (const invalid of [
      { ...selected, format: 17 },
      { ...selected, domains: [{ ...declaration, migrations: [] }] },
      {
        ...selected,
        domains: [{ ...declaration, migrations: [{ ...migration, fromVersion: 0 }] }],
      },
      { ...selected, domains: [{ ...declaration, stateVersion: 3 }] },
    ])
      expect(() => decode(invalid)).toThrow();
    const domain = {
      declaration,
      state: Schema.Struct({ label: Schema.String }),
      initialState: { label: "" },
      commands: [
        defineFeatureDomainCommand({
          localId: "clear",
          version: "1",
          input: Schema.Struct({}),
          output: Schema.Null,
          error: Schema.Never,
          decide: () =>
            Result.succeed({
              state: { label: "" },
              events: [],
              intents: [],
              jobs: [],
              result: null,
            }),
        }),
      ],
      events: [],
      tasks: [],
      migrations: [{ ...migration, migrate: () => Result.succeed({ label: "migrated" }) }],
    } satisfies FeatureDomainImplementation;
    const featurePlugin = {
      ...release,
      target: "node",
      domains: [domain],
      activate: Effect.succeed([]),
    };
    expect(validateServerFeaturePluginIdentity({ featurePlugin }, selected).domains).toHaveLength(
      1,
    );
    for (const migrations of [
      [],
      [{ ...domain.migrations[0], checksum: "b".repeat(64) }],
      [{ ...domain.migrations[0], migrate: null }],
    ])
      expect(() =>
        validateServerFeaturePluginIdentity(
          { featurePlugin: { ...featurePlugin, domains: [{ ...domain, migrations }] } },
          selected,
        ),
      ).toThrow();
  });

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
