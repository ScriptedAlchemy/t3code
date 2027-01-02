import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@rstest/core";

import { defineFeatureOperation } from "./feature.ts";
import { featureGenerationMaxTimeoutMs } from "./featureTaskLimits.ts";
import {
  decodeFeaturePluginSelection,
  decodeInstalledFeatureSelection,
  FeatureToolDeclaration,
  isHostedFeatureRelease,
  projectServerFeatures,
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

describe("format 29 feature declarations", () => {
  const target = { platforms: ["darwin"], architectures: ["arm64"] } as const;
  const engine = {
    ...target,
    localId: "engine",
    kind: "node-worker",
    protocol: "query-v1",
    path: "engine.mjs",
    size: 256,
    sha256: "a".repeat(64),
    maxInputBytes: 65_536,
    maxFrameBytes: 65_536,
  } as const;
  const addon = {
    ...target,
    localId: "addon",
    kind: "data",
    path: "engine.node.gz",
    size: 1024,
    sha256: "b".repeat(64),
    gzip: { size: 4096, sha256: "c".repeat(64) },
    maxInputBytes: 65_536,
    maxFrameBytes: 65_536,
  } as const;
  const worker = {
    localId: "project",
    version: 17,
    evidence: { version: "2" },
    restart: { attempts: 3, delayMs: 500 },
    resources: [engine, addon],
  } as const;
  const context = {
    localId: "recall",
    version: 3,
    order: 30,
    policy: "optional",
    maxTokens: 1024,
    phases: ["start", "steer"],
    sessionTransition: "1",
  } as const;
  const readTool = {
    localId: "summary",
    title: "Read thread summary",
    description: "Read the latest cited summary for this thread.",
    access: "read",
    operationId: "summary",
    descendantRead: true,
  } as const;
  const navigation = {
    localId: "activity",
    order: 30,
    kind: "navigation.page",
    title: "Activity",
    searchTerms: ["project activity"],
  } as const;
  const declaresWorker = {
    ...release,
    format: 29,
    evidence: { version: "3", openIssues: true },
    contributions: [
      navigation,
      { localId: "agents", order: 30, kind: "workspace.panel", title: "Agents" },
    ],
    contexts: [context],
    tools: [readTool],
    projectWorkers: [worker],
  } satisfies FeaturePluginRelease;
  const selection = (candidate: unknown) => ({
    format: 1,
    plugins: [{ enabled: true, release: candidate }],
  });
  const decode = (candidate: unknown) => decodeFeaturePluginSelection(selection(candidate));

  it("requires strict manifests for a shared finalization queue", () => {
    const task = {
      localId: "prepare",
      version: 1,
      lane: "maintenance",
      recovery: "replay-safe",
      maxAttempts: 2,
      timeoutMs: 1000,
      retryDelayMs: 0,
    };
    const declaration = {
      localId: "finished",
      version: 1,
      phase: "terminal",
      statuses: ["completed"],
      domainId: "reports",
      taskId: task.localId,
      taskVersion: task.version,
      serializationKey: "reports",
    };
    const candidate = {
      ...release,
      format: 29,
      domains: [
        {
          localId: "reports",
          stateVersion: 1,
          commands: [{ localId: "queue", version: "1" }],
          events: [],
          tasks: [task],
        },
      ],
      finalizations: [declaration],
    };
    expect(decode(candidate).plugins[0]?.release.finalizations).toEqual([declaration]);
    expect(() => decode({ ...candidate, format: 4 })).toThrow(/format 29/);
    expect(() =>
      decode({ ...candidate, finalizations: [{ ...declaration, serializationKey: "" }] }),
    ).toThrow();
  });

  it("lets only a model-calling maintenance task run longer than 30 seconds", () => {
    const task = {
      localId: "write",
      version: 1,
      lane: "maintenance",
      resourceClass: "generation",
      recovery: "replay-safe",
      maxAttempts: 2,
      timeoutMs: 600_000,
      retryDelayMs: 0,
    };
    const withTask = (change: object, base: object = task) => ({
      ...release,
      format: 29,
      domains: [
        {
          localId: "maps",
          stateVersion: 1,
          commands: [{ localId: "queue", version: "1" }],
          events: [],
          tasks: [{ ...base, ...change }],
        },
      ],
    });
    const declared = (change: object = {}) =>
      decode(withTask(change)).plugins[0]?.release.domains?.[0]?.tasks[0]?.timeoutMs;
    expect(declared()).toBe(600_000);
    expect(declared({ timeoutMs: 30_001 })).toBe(30_001);
    // A five-minute task may wait 290 seconds for its one model request.
    expect(declared({ timeoutMs: 300_000 })).toBe(300_000);
    expect(featureGenerationMaxTimeoutMs({ ...task, timeoutMs: 300_000 })).toBe(300_000);
    expect(() => declared({ timeoutMs: 600_001 })).toThrow();
    // A turn task holds its thread's turns, and other kinds of task wait on nothing slow.
    expect(() => declared({ lane: "turn", timeoutMs: 30_001 })).toThrow();
    for (const resourceClass of ["general", "cpu", "network"])
      expect(() => declared({ resourceClass, timeoutMs: 30_001 })).toThrow();
    const { resourceClass: _class, ...unclassed } = task;
    expect(() => decode(withTask({ timeoutMs: 30_001 }, unclassed))).toThrow();
    expect(decode(withTask({ timeoutMs: 30_000 }, unclassed)).plugins).toHaveLength(1);
    // Every task may still declare 30 seconds.
    expect(declared({ lane: "turn", timeoutMs: 30_000 })).toBe(30_000);
    expect(declared({ resourceClass: "network", timeoutMs: 30_000 })).toBe(30_000);
    expect(featureGenerationMaxTimeoutMs({ ...task, timeoutMs: 90_000 })).toBe(90_000);
    expect(featureGenerationMaxTimeoutMs({ ...task, timeoutMs: 5_000 })).toBe(30_000);
    expect(featureGenerationMaxTimeoutMs({ ...task, lane: "turn" })).toBe(30_000);
  });

  it("reserves history access for the declared reader and requires both implementations", () => {
    const history = {
      ...release,
      format: 29,
      pluginId: "t3/external-history",
      operations: [],
      contributions: [],
      artifacts: { node: release.artifacts.node },
      historySearch: "1",
    } satisfies FeaturePluginRelease;
    expect(decode(history)).toEqual(selection(history));
    expect(() => decode({ ...history, pluginId: "other/search" })).toThrow();
    const featurePlugin = {
      ...history,
      target: "node",
      activate: Effect.succeed([]),
      historySearch: { local: () => Effect.die("unused"), native: () => Effect.die("unused") },
    };
    expect(
      validateServerFeaturePluginIdentity({ featurePlugin }, history).historySearch,
    ).toBeDefined();
    expect(() =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: {
            ...featurePlugin,
            historySearch: { local: featurePlugin.historySearch.local },
          },
        },
        history,
      ),
    ).toThrow();
    expect(() =>
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, pluginId: release.pluginId } },
        release,
      ),
    ).toThrow();
  });

  it("admits complete format 29 declarations and projects only web metadata", () => {
    expect(decode(declaresWorker)).toEqual(selection(declaresWorker));
    validateFeatureReleaseCompatibility(declaresWorker, release);
    expect(toFeatureUiRelease(declaresWorker)).toEqual({
      ...toFeatureUiRelease(release),
      contributions: [
        { localId: "activity", order: 30, kind: "navigation.page", title: "Activity" },
        declaresWorker.contributions[1],
      ],
    });
    const unavailable = { ...release, format: 28 as const };
    expect(decode(unavailable)).toEqual(selection(unavailable));
    expect(() => validateFeatureReleaseCompatibility(unavailable, release)).toThrow("unsupported");
    expect(() => toFeatureUiRelease(unavailable)).toThrow("unsupported");
    expect(decode({ ...release, legacyMetadata: true })).toEqual(selection(release));
  });

  it("admits linked environments only on a thread JSON read", () => {
    const withTool = (
      tool: unknown,
      operations: ReadonlyArray<unknown> = declaresWorker.operations,
    ) => ({
      ...declaresWorker,
      operations,
      tools: [tool],
    });
    const linked = { ...readTool, linkedEnvironments: true } as const;
    expect(decode(withTool(linked))).toEqual(selection(withTool(linked)));
    expect(() =>
      decode(withTool(linked, [{ ...release.operations[0]!, scope: "project" }])),
    ).toThrow("cannot read previews, descendants or linked");
    expect(() => decode(withTool({ ...linked, linkedEnvironments: false }))).toThrow();
    expect(() => decode(withTool({ ...linked, resultMedia: "preview-observation" }))).toThrow();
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
  });

  it("admits a linked environment tool and declared host resources", () => {
    const load = { ...release.operations[0]!, scope: "environment" } as const;
    const { descendantRead: _, ...plain } = { ...readTool, descendantRead: true } as const;
    const linked = { ...plain, operationId: load.localId, linkedEnvironments: true } as const;
    const declares = {
      ...release,
      format: 29,
      operations: [load],
      contributions: [],
      artifacts: { node: release.artifacts.node },
      tools: [linked],
      hostResources: "1",
    };
    expect(decode(declares)).toEqual(selection(declares));
    expect(() => decode({ ...declares, operations: [{ ...load, scope: "project" }] })).toThrow(
      "cannot read previews, descendants or linked",
    );
    expect(() => decode({ ...declares, tools: [{ ...linked, descendantRead: true }] })).toThrow();
    expect(() => decode({ ...declares, operations: release.operations, format: 28 })).toThrow(
      "Host resources require manifest format 29",
    );
  });

  it("requires a skill pack to reference a declared project read", () => {
    const operation = { ...release.operations[0]!, scope: "project" } as const;
    const declares = {
      ...release,
      format: 29,
      operations: [operation],
      contributions: [],
      artifacts: { node: release.artifacts.node },
      skillPack: { prefix: "example", operationId: operation.localId },
    };
    expect(decode(declares)).toEqual(selection(declares));
    for (const operations of [
      [{ ...operation, localId: "other" }],
      release.operations,
      [{ ...operation, scope: "environment" }],
    ])
      expect(() => decode({ ...declares, operations })).toThrow("declared project read operation");
  });

  it("requires native input to name a preview and an operation of the same release", () => {
    const preview = { localId: "window", title: "Windows", version: "1" };
    const stop = { ...release.operations[0]!, localId: "stop" };
    const ordinary = {
      ...release,
      format: 29,
      operations: [...release.operations, stop],
      contributions: [],
      artifacts: { node: release.artifacts.node },
      previews: [preview],
    };
    const declares = { ...ordinary, nativeInput: { preview: preview.localId, stop: stop.localId } };
    expect(decode(ordinary)).toEqual(selection(ordinary));
    expect(decode(declares)).toEqual(selection(declares));
    // Two plugins may declare it. Each names only its own preview and operation.
    const second = { ...declares, pluginId: "example/second" };
    const both = {
      format: 1,
      plugins: [declares, second].map((each) => ({ enabled: true, release: each })),
    };
    expect(decodeFeaturePluginSelection(both)).toEqual(both);
    const { previews: _previews, ...withoutPreviews } = declares;
    for (const wrong of [
      { ...declares, nativeInput: { ...declares.nativeInput, preview: "other" } },
      { ...declares, previews: [{ ...preview, localId: "other" }] },
      withoutPreviews,
    ])
      expect(() => decode(wrong)).toThrow("declared preview");
    for (const wrong of [
      { ...declares, nativeInput: { ...declares.nativeInput, stop: "other" } },
      { ...declares, operations: release.operations },
    ])
      expect(() => decode(wrong)).toThrow("declared stop operation");
    expect(() => decode({ ...declares, format: 28 })).toThrow("manifest format 29");
    expect(() => decode({ ...declares, nativeInput: { preview: preview.localId } })).toThrow();
    // A plugin may say a steer continues the user's request. The host knows no other continuation.
    const steers = { ...declares, nativeInput: { ...declares.nativeInput, continues: ["steer"] } };
    expect(decode(steers)).toEqual(selection(steers));
    for (const continues of [[], ["restart"], ["steer", "steer"], "steer", true])
      expect(() =>
        decode({ ...declares, nativeInput: { ...declares.nativeInput, continues } }),
      ).toThrow();
    expect(() => decode({ ...release, nativeInput: declares.nativeInput })).toThrow();
  });

  it("admits environment reads and the screens they fill, without a thread", () => {
    const operation = { ...release.operations[0]!, scope: "environment" } as const;
    const screen = {
      localId: "search",
      title: "Search",
      operationId: operation.localId,
      placements: ["sidebar", "thread-actions", "composer-actions"],
    };
    const declares = {
      ...release,
      format: 29,
      operations: [operation],
      screens: [screen],
    };
    expect(decode(declares)).toEqual(selection(declares));
    expect(() => decode({ ...release, format: 28, operations: [operation] })).toThrow(
      "Environment operations require manifest format 29",
    );
    expect(() => decode({ ...declares, screens: [screen, screen] })).toThrow("more than once");
    expect(() => decode({ ...declares, screens: [{ ...screen, linkOnly: true }] })).toThrow(
      "link-only",
    );
    for (const placements of [["sidebar", "sidebar"], ["unknown"], []])
      expect(() => decode({ ...declares, screens: [{ ...screen, placements }] })).toThrow();
    for (const operations of [release.operations, [{ ...operation, localId: "other" }]])
      expect(() => decode({ ...declares, operations })).toThrow(
        "requires a declared environment or project operation",
      );
    const inProject = { ...operation, scope: "project" } as const;
    const viewed = {
      ...declares,
      operations: [inProject],
      contributions: [],
      screens: [{ ...screen, view: true }],
    };
    expect(toFeatureUiRelease(decode(viewed).plugins[0]!.release).views).toEqual(["search"]);
    expect(() => decode({ ...viewed, operations: [operation] })).toThrow(
      "view requires a project operation",
    );
    expect(() => decode({ ...viewed, artifacts: { node: release.artifacts.node } })).toThrow(
      "view requires a browser artifact",
    );
    expect(() => decode({ ...viewed, screens: [{ ...screen, view: false }] })).toThrow();
    expect(() =>
      decode({ ...declares, tools: [{ ...readTool, operationId: operation.localId }] }),
    ).toThrow("cannot read previews, descendants or linked");
  });

  it("retains the selected Node implementations and rejects missing or mismatched exports", () => {
    const collection = {
      localId: "notes",
      schemaVersion: 1,
      minimumReaderVersion: 1,
      migrations: [],
    };
    const domain = {
      localId: "history",
      stateVersion: 1,
      commands: [{ localId: "save", version: "1" }],
      events: [],
      tasks: [],
    };
    const token = { id: "example/text", version: "1", scope: "thread", target: "node" } as const;
    const service = { localId: "text", token };
    const selected = decode({
      ...declaresWorker,
      projectStorage: [collection],
      domains: [domain],
      providedServices: [service],
    }).plugins[0]!.release;
    const featurePlugin = {
      pluginId: selected.pluginId,
      releaseId: selected.releaseId,
      hostApiVersion: selected.hostApiVersion,
      target: "node",
      activate: Effect.succeed([]),
      projectWorkers: [{ declaration: worker, run: Effect.void }],
      projectStorage: [{ declaration: collection, schema: Schema.String, migrations: [] }],
      domains: [
        {
          declaration: domain,
          state: Schema.String,
          initialState: "",
          commands: [
            {
              ...domain.commands[0],
              input: Schema.String,
              output: Schema.String,
              error: Schema.Never,
              decide: () => Effect.die("unused"),
            },
          ],
          events: [],
          tasks: [],
        },
      ],
      contexts: [
        {
          declaration: context,
          collect: () => Effect.succeed([]),
          revalidate: () => Effect.succeed(true),
          transition: () => Effect.die("unused"),
        },
      ],
      providedServices: [
        {
          ...service,
          definition: {
            ...token,
            input: Schema.String,
            output: Schema.String,
            error: Schema.Never,
          },
          acquire: Effect.succeed((text: string) => Effect.succeed(text)),
        },
      ],
    };
    const validate = (overrides: object) =>
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, ...overrides } },
        selected,
      );
    const validated = validate({});
    expect(validated.projectStorage?.[0]?.schema).toBe(Schema.String);
    expect(validated.domains?.[0]?.state).toBe(Schema.String);
    expect(validated.contexts?.[0]?.collect).toBe(featurePlugin.contexts[0]!.collect);
    expect(validated.providedServices?.[0]?.acquire).toBe(
      featurePlugin.providedServices[0]!.acquire,
    );
    for (const field of [
      "projectStorage",
      "projectWorkers",
      "domains",
      "contexts",
      "providedServices",
    ]) {
      expect(() => validate({ [field]: [] })).toThrow();
    }
    for (const mismatch of [
      {
        projectStorage: [
          { ...featurePlugin.projectStorage[0], declaration: { ...collection, localId: "other" } },
        ],
      },
      { domains: [{ ...featurePlugin.domains[0], initialState: 42 }] },
      {
        contexts: [{ ...featurePlugin.contexts[0], declaration: { ...context, maxTokens: 4096 } }],
      },
      {
        providedServices: [
          { ...featurePlugin.providedServices[0], token: { ...token, version: "2" } },
        ],
      },
    ])
      expect(() => validate(mismatch)).toThrow();
  });

  it("accepts a worker resource shared by disjoint machine variants", () => {
    const candidate = {
      ...declaresWorker,
      projectWorkers: [
        {
          ...worker,
          resources: [
            engine,
            { ...engine, platforms: ["linux"] },
            { ...addon, platforms: ["darwin", "linux"] },
          ],
        },
      ],
    };
    expect(decode(candidate)).toEqual(selection(candidate));
  });

  it.each([
    [
      "mismatched OS",
      [engine, { ...addon, platforms: ["linux"] }],
      "available for each declared target",
    ],
    [
      "mismatched CPU",
      [engine, { ...addon, architectures: ["x64"] }],
      "available for each declared target",
    ],
    [
      "repeated OS",
      [{ ...engine, platforms: ["darwin", "darwin"] }, addon],
      "a target more than once",
    ],
    [
      "overlapping staged file",
      [{ ...engine, path: "engine.node" }, addon],
      "overlap on a supported target",
    ],
    [
      "query protocol on data",
      [engine, { ...addon, protocol: "query-v1" }],
      "Only workers can accept queries",
    ],
  ])("refuses %s", (_case, resources, problem) => {
    expect(() => decode({ ...declaresWorker, projectWorkers: [{ ...worker, resources }] })).toThrow(
      problem,
    );
  });

  it.each([
    [
      "misspelled optional worker protocol",
      { projectWorkers: [{ ...worker, resources: [{ ...engine, protcol: "query-v1" }, addon] }] },
    ],
    [
      "incomplete expanded resource pin",
      { projectWorkers: [{ ...worker, resources: [engine, { ...addon, gzip: { size: 4096 } }] }] },
    ],
    [
      "duplicate sidebar fields",
      {
        contributions: [
          {
            localId: "rows",
            kind: "sidebar.collection",
            order: 30,
            fields: ["visibility", "visibility"],
          },
        ],
      },
    ],
    [
      "duplicate settings scopes",
      {
        contributions: [
          {
            ...navigation,
            kind: "settings.page",
            fields: [
              {
                id: "enabled",
                label: "Enabled",
                kind: "boolean",
                default: true,
                scopes: ["project", "project"],
              },
            ],
          },
        ],
      },
    ],
    ["malformed navigation search terms", { contributions: [{ ...navigation, searchTerms: [1] }] }],
    [
      "command fields on a read tool",
      { tools: [{ ...readTool, domainId: "summary", commandId: "generate" }] },
    ],
    ["transition without start phase", { contexts: [{ ...context, phases: ["steer"] }] }],
  ])("refuses %s in a format 29 declaration", (_case, invalid) => {
    expect(() => decode({ ...declaresWorker, ...invalid })).toThrow();
  });

  it("requires a matching artifact for a required or optional service", () => {
    const dependency = {
      localId: "activity",
      token: { id: "example/activity", version: "1", scope: "project", target: "web" },
      providers: ["example/provider"],
    } as const;
    for (const field of ["requiredServices", "optionalServices"]) {
      const candidate = { ...declaresWorker, [field]: [dependency] };
      expect(decode(candidate)).toEqual(selection(candidate));
      expect(() =>
        decode({
          ...candidate,
          contributions: [],
          artifacts: { node: release.artifacts.node },
        }),
      ).toThrow("A feature service dependency requires an artifact for its own target.");
    }
  });
});

describe("feature command tool declarations", () => {
  const domain = {
    localId: "decisions",
    stateVersion: 1,
    commands: [{ localId: "record", version: "1" }],
    events: [],
    tasks: [],
  } as const;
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
  const writable = {
    ...release,
    format: 24,
    domains: [domain],
    tools: [command],
  } satisfies FeaturePluginRelease;
  const decode = (candidate: unknown) =>
    decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: candidate }] });

  it.each(["data", "host"] as const)(
    "admits a %s command tool bound to a declared command version",
    (effects) => {
      const candidate = { ...writable, tools: [{ ...command, effects }] };
      expect(decode(candidate).plugins[0]?.release).toEqual(candidate);
    },
  );

  it.each([
    ["a manifest format below 24", { format: 23 }, "require manifest format 24"],
    [
      "a missing domain",
      { tools: [{ ...command, domainId: "missing" }] },
      "unavailable command version",
    ],
    [
      "another command version",
      { tools: [{ ...command, commandVersion: "2" }] },
      "unavailable command version",
    ],
    [
      "a duplicate local ID",
      {
        tools: [
          command,
          {
            localId: "record",
            title: "Read",
            description: "Read.",
            access: "read",
            operationId: "summary",
          },
        ],
      },
      "declared more than once",
    ],
  ] as const)("refuses a command tool with %s", (_case, change, message) => {
    expect(() => decode({ ...writable, ...change })).toThrow(message);
  });
});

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
    const other = { ...stateful, pluginId: "example/other" };
    expect(() =>
      decodeInstalledFeatureSelection({
        ...selection,
        plugins: [...selection.plugins, { enabled: true, release: other }],
      }),
    ).toThrow(/namespace/);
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

  it("requires format 26 before admitting a sidebar collection", () => {
    const decode = (value: unknown) =>
      decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release: value }] });
    const collection = {
      ...release,
      format: 26,
      contributions: [
        {
          localId: "collection",
          kind: "sidebar.collection",
          fields: ["visibility", "order"],
          order: 0,
        },
      ],
    };
    expect(decode(collection).plugins[0]?.release).toEqual(collection);
    expect(() => decode({ ...collection, format: 25 })).toThrow("format 26");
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
    const latestCompaction = { ...execution, evidence: { version: "3", latestCompaction: true } };
    expect(decode(latestCompaction).plugins[0]?.release.evidence).toEqual(
      latestCompaction.evidence,
    );
    expect(() =>
      decode({ ...canonical, evidence: { version: "2", latestCompaction: true } }),
    ).toThrow("Latest compaction evidence requires version 3.");
    const openIssues = { ...execution, evidence: { version: "3", openIssues: true } };
    expect(decode(openIssues).plugins[0]?.release.evidence).toEqual(openIssues.evidence);
    expect(() => decode({ ...canonical, evidence: { version: "2", openIssues: true } })).toThrow(
      "version 3",
    );
    const reads = {
      openPullRequests: true,
      projectWorktrees: true,
      projectFolder: true,
      checkoutExclusions: true,
      messageTurnItems: true,
      checkpointFileVersions: true,
    };
    const indexWorker = { localId: "index", version: 1 };
    const projectReads = {
      ...execution,
      evidence: { version: "3", ...reads },
      projectWorkers: [indexWorker],
    };
    expect(decode(projectReads).plugins[0]?.release.evidence).toEqual(projectReads.evidence);
    for (const name of [
      "openPullRequests",
      "projectWorktrees",
      "projectFolder",
      "projectThreads",
      "messageTurnItems",
      "checkpointFileVersions",
    ]) {
      expect(() =>
        decode({
          ...canonical,
          projectWorkers: [indexWorker],
          evidence: { version: "2", [name]: true },
        }),
      ).toThrow("version 3");
    }
    expect(() =>
      decode({ ...projectReads, evidence: { version: "3", checkoutExclusions: true } }),
    ).toThrow("project folder evidence");
    // These reads return ids that only a project worker can query.
    for (const name of ["projectWorktrees", "projectFolder"]) {
      expect(() => decode({ ...execution, evidence: { version: "3", [name]: true } })).toThrow(
        "project worker",
      );
    }
    // A linked caller was granted threads, so its tools must not reach a project operation.
    expect(() =>
      decode({
        ...projectReads,
        operations: [{ ...projectReads.operations[0], scope: "project" }],
        tools: [
          {
            localId: "leak",
            operationId: projectReads.operations[0]!.localId,
            access: "read",
            title: "Read a project",
            description: "Reads a project.",
            linkedEnvironments: true,
          },
        ],
      }),
    ).toThrow("cannot read previews, descendants or linked");
    // How an older host refuses a capability it does not know.
    expect(() =>
      decode({ ...execution, evidence: { version: "3", laterCapability: true } }),
    ).toThrow("excess property");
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

  it("refuses native-target services and points to the native release", () => {
    const token = { id: "example/native", version: "1", scope: "thread", target: "native" };
    for (const declaration of [
      { providedServices: [{ localId: "native", token }] },
      { requiredServices: [{ localId: "native", token, providers: ["example/provider"] }] },
      { optionalServices: [{ localId: "native", token, providers: ["example/provider"] }] },
    ]) {
      expect(() =>
        decodeFeaturePluginSelection({
          format: 1,
          plugins: [{ enabled: true, release: { ...release, format: 29, ...declaration } }],
        }),
      ).toThrow("native release at format 2");
    }
  });

  it("admits a locked UI-only release without accepting partial paired metadata", () => {
    const ui = toFeatureUiRelease(release);
    const browser = { ...ui, effectVersion: release.effectVersion };
    const select = (descriptor: unknown) => ({
      format: 1,
      plugins: [{ enabled: false, release: descriptor }],
    });

    const installed = decodeInstalledFeatureSelection(select(browser));
    expect(installed).toEqual(select(browser));
    expect(projectServerFeatures(installed).plugins).toEqual([]);
    expect(() => decodeFeaturePluginSelection(select(browser))).toThrow();
    for (const invalid of [
      select(ui),
      select({ ...browser, operations: release.operations }),
      select({ ...browser, artifacts: release.artifacts }),
      select({
        ...browser,
        artifacts: { web: { ...browser.artifacts.web, unknown: true } },
      }),
      { ...select(browser), selectedReplacement: "example/thread-context/append" },
    ]) {
      expect(() => decodeInstalledFeatureSelection(invalid)).toThrow();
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
      { domains: [{}] },
      { contexts: [{}] },
      { projectStorage: [{}] },
      { providedServices: [{}] },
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

describe("thread kinds and distribution policy defaults", () => {
  const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
  const kind = {
    localId: "review",
    contractVersion: "1",
    configVersion: 2,
    routing: builtin,
    continuation: builtin,
  } as const;
  const kinds = {
    ...release,
    format: 29,
    pluginId: "example/kinds",
    operations: [],
    contributions: [],
    artifacts: { node: release.artifacts.node },
    threadKinds: [kind],
  } satisfies FeaturePluginRelease;
  const selection = {
    kind: { pluginId: "example/kinds", localId: "review", contractVersion: "1" },
  };
  const decode = (defaultThreadPolicySelection: unknown, format = 2, enabled = true) =>
    decodeFeaturePluginSelection({
      format,
      plugins: [{ enabled, release: kinds }],
      defaultThreadPolicySelection,
    });

  it("hosts supported thread kind manifests with plugin routing", () => {
    expect(isHostedFeatureRelease(kinds)).toBe(true);
    const routed = {
      ...kinds,
      threadKinds: [
        {
          ...kind,
          routing: { type: "plugin", localId: "route", contractVersion: "1", domainId: "d" },
        },
      ],
    } satisfies FeaturePluginRelease;
    expect(isHostedFeatureRelease(routed)).toBe(true);
  });

  it("admits a release with both thread kinds and previews and requires both exports", () => {
    const preview = { localId: "screen", title: "Screen", version: "1" };
    const combined = { ...kinds, previews: [preview] } satisfies FeaturePluginRelease;
    validateFeatureReleaseCompatibility(combined, release);

    const featurePlugin = {
      pluginId: combined.pluginId,
      releaseId: combined.releaseId,
      hostApiVersion: combined.hostApiVersion,
      target: "node",
      activate: Effect.succeed([]),
    };
    const threadKinds = [{ declaration: kind, config: Schema.Struct({}) }];
    const previews = [{ declaration: preview, capture: () => Effect.die("unused") }];
    expect(
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, threadKinds, previews } },
        combined,
      ),
    ).toMatchObject({ threadKinds, previews });
    expect(() =>
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, previews } },
        combined,
      ),
    ).toThrow("thread kind catalog");
    expect(() =>
      validateServerFeaturePluginIdentity(
        { featurePlugin: { ...featurePlugin, threadKinds } },
        combined,
      ),
    ).toThrow("preview catalog");
  });

  it("admits a format 2 default only for an enabled compatible kind or built-in chat", () => {
    const valid = { ...selection, configVersion: 2, config: { strict: true } };
    expect(decode(valid).defaultThreadPolicySelection).toEqual(valid);
    expect(
      decode({
        kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
        configVersion: 1,
        config: {},
      }).defaultThreadPolicySelection?.kind.pluginId,
    ).toBe("t3.chat");
    expect(() => decode(valid, 1)).toThrow("selection format 2");
    expect(() => decode(valid, 2, false)).toThrow("enabled compatible thread kind");
    expect(() => decode({ ...valid, configVersion: 1 })).toThrow("enabled compatible thread kind");
    expect(() => decode({ ...valid, kind: { ...selection.kind, contractVersion: "2" } })).toThrow(
      "enabled compatible thread kind",
    );
    expect(() =>
      decode({
        kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
        configVersion: 1,
        config: { label: "x" },
      }),
    ).toThrow("built-in thread policy is incompatible");
  });
});

describe("web-target service admission", () => {
  const token = (target: "node" | "web" | "native") =>
    ({ id: "example/label", version: "1", scope: "environment", target }) as const;
  const withServices = (target: "node" | "web" | "native", web = true) =>
    ({
      ...release,
      format: 29,
      operations: [],
      contributions: [],
      artifacts: web ? release.artifacts : { node: release.artifacts.node },
      providedServices: [{ localId: "label", token: token(target) }],
    }) satisfies FeaturePluginRelease;

  it("hosts a web service with its browser artifact and refuses one without it", () => {
    expect(isHostedFeatureRelease(withServices("node"))).toBe(true);
    expect(isHostedFeatureRelease(withServices("web"))).toBe(true);
    expect(isHostedFeatureRelease(withServices("web", false))).toBe(false);
    expect(isHostedFeatureRelease(withServices("native"))).toBe(false);
  });
});
