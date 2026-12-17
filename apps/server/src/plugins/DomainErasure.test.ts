import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type PluginCommandInput,
  type PluginOperationScope,
} from "@t3tools/contracts";
import {
  defineFeatureDomainCommand,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
} from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";

const environmentId = EnvironmentId.make("environment:erasure");
const projectId = ProjectId.make("project:erasure");
const otherProjectId = ProjectId.make("project:erasure-other");
const threadId = ThreadId.make("thread:erasure-author");
const readerThreadId = ThreadId.make("thread:erasure-reader");
const otherThreadId = ThreadId.make("thread:erasure-other-project");
const scope = { environmentId, projectId, threadId };
const otherScope = { environmentId, projectId: otherProjectId, threadId: otherThreadId };
const pluginId = "example/erasure";
const generation = "erasure-generation-1";
const principal = {
  sessionId: "session:erasure",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const Fact = Schema.Struct({ text: Schema.String });
const SaveInput = Schema.Struct({ text: Schema.String, projectRevision: Schema.Int });
const plan = (patch: Partial<FeatureDomainPlan>): FeatureDomainPlan => ({
  state: {},
  events: [],
  intents: [],
  jobs: [],
  result: {},
  ...patch,
});
const save = (version: "1" | "2") =>
  defineFeatureDomainCommand({
    localId: "save",
    version,
    input: SaveInput,
    output: Schema.Unknown,
    error: Schema.Never,
    decide: ({ command }) => {
      const revision = command.projectRevision + 1;
      return Result.succeed(
        plan({
          result: version === "1" ? { text: command.text } : { revision },
          projectWrites: [
            {
              collectionId: "facts",
              mutationId: "save",
              expectedRevision: command.projectRevision,
              changes: [{ type: "put", key: `fact/${revision}`, value: { text: command.text } }],
            },
          ],
        }),
      );
    },
  });
const erase = defineFeatureDomainCommand({
  localId: "erase",
  version: "1",
  input: Schema.Struct({
    revision: Schema.Int,
    projectRevision: Schema.Int,
    writeCollection: Schema.optionalKey(Schema.Boolean),
    target: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Unknown,
  error: Schema.Never,
  decide: ({ command }) =>
    Result.succeed(
      plan({
        intents: [
          {
            type: "receipt.erase",
            collectionId: "facts",
            revision: command.revision,
            retainResultFor: [{ localId: "save", version: "2" }],
          },
          {
            type: "derived-state.erase",
            domainId: command.target ?? "summary",
            collectionId: "facts",
            revision: command.revision,
          },
          { type: "context-source.erase", sourceId: `facts/${command.revision}` },
        ],
        ...(command.writeCollection === false
          ? {}
          : {
              projectWrites: [
                {
                  collectionId: "facts",
                  mutationId: "erase",
                  expectedRevision: command.projectRevision,
                  changes: [{ type: "delete", key: `fact/${command.revision}` }],
                },
              ],
            }),
      }),
    ),
});
const notes: FeatureDomainImplementation = {
  declaration: {
    localId: "notes",
    stateVersion: 1,
    events: [],
    tasks: [],
    commands: [
      { localId: "save", version: "1" },
      { localId: "save", version: "2" },
      { localId: "erase", version: "1" },
    ],
  },
  state: Schema.Struct({}),
  initialState: {},
  events: [],
  tasks: [],
  commands: [save("1"), save("2"), erase],
};
const other: FeatureDomainImplementation = {
  declaration: {
    localId: "other",
    stateVersion: 1,
    events: [],
    tasks: [],
    commands: [{ localId: "echo", version: "1" }],
  },
  state: Schema.Struct({}),
  initialState: {},
  events: [],
  tasks: [],
  commands: [
    defineFeatureDomainCommand({
      localId: "echo",
      version: "1",
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.Unknown,
      error: Schema.Never,
      decide: ({ command }) => Result.succeed(plan({ result: { text: command.text } })),
    }),
  ],
};

const summary: FeatureDomainImplementation = {
  ...other,
  declaration: { ...other.declaration, localId: "summary" },
  projectDerivation: { collectionId: "facts", revisionPath: ["source", "revision"] },
  initialState: null,
  state: Schema.NullOr(
    Schema.Struct({
      source: Schema.Struct({ revision: Schema.Int }),
      text: Schema.String,
    }),
  ),
  commands: [
    defineFeatureDomainCommand({
      localId: "echo",
      version: "1",
      input: Schema.Struct({ revision: Schema.Int }),
      output: Schema.Unknown,
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed(
          plan({
            state: { source: command, text: "derived from " + command.revision },
          }),
        ),
    }),
  ],
};
const reader = { ...scope, threadId: readerThreadId };

function thread(id: ThreadId, owner: ProjectId): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: owner,
    title: String(id),
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
}

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  for (const owner of [projectId, otherProjectId]) {
    const commandId = CommandId.make(`create:${owner}`);
    yield* sink.commitProjectCommand({
      commandId,
      projectId: owner,
      commandType: "project.create",
      acceptedAt: now,
      event: {
        eventId: EventId.make(`created:${owner}`),
        aggregateKind: "project",
        aggregateId: owner,
        commandId,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        occurredAt: DateTime.formatIso(now),
        type: "project.created",
        payload: {
          projectId: owner,
          title: String(owner),
          workspaceRoot: `/workspace/${owner}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      },
    });
  }
  yield* sink.write({
    events: [
      thread(threadId, projectId),
      thread(readerThreadId, projectId),
      thread(otherThreadId, otherProjectId),
    ].map((payload) => ({
      id: EventId.make(`created:${payload.id}`),
      type: "thread.created" as const,
      threadId: payload.id,
      occurredAt: now,
      payload,
    })),
  });
  const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
  const binding = storage.bind({
    pluginId,
    environmentId,
    isCurrent: () => true,
    collections: [
      {
        declaration: {
          localId: "facts",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [],
        },
        schema: Fact,
        migrations: [],
      },
    ],
  });
  const registry = yield* DomainRegistry.DomainRegistry;
  for (const domain of [notes, other, summary])
    yield* registry.register({
      pluginId,
      releaseId: "erasure-v1",
      generation,
      projectStorage: binding,
      domain,
    });
});

const makeLayer = (deliveries: boolean) => {
  const stores = Layer.mergeAll(
    deliveries
      ? ContextDeliveryStore.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto))
      : Layer.empty,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
    DomainStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  return DomainCommit.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        FeatureProjectStorageStore.layer.pipe(Layer.provide(stores)),
        EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
        DomainRegistry.layer,
        TaskRegistry.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
};

const command = (
  id: string,
  domainId: string,
  commandName: string,
  commandVersion: string,
  input: PluginCommandInput["input"],
  target: PluginOperationScope = scope,
): PluginCommandInput => ({
  pluginId,
  releaseId: "erasure-v1",
  generation,
  domainId,
  commandName,
  commandVersion,
  commandId: CommandId.make(id),
  requestId: `request:${id}`,
  scope: target,
  input,
});

const contextRequest = (key: string, target: PluginOperationScope) => ({
  scope: target,
  runId: RunId.make(`run:${key}`),
  attemptId: RunAttemptId.make(`attempt:${key}`),
  messageId: MessageId.make(`message:${key}`),
  providerThreadId: ProviderThreadId.make(`provider:${target.threadId}`),
  phase: "start" as const,
  text: "Recall facts.",
});
const contextPlan = (sourceId: string, text: string) => [
  {
    pluginId,
    releaseId: "erasure-v1",
    generation,
    contributorId: "facts",
    contributorVersion: 1,
    items: [{ localId: "fact", sourceId, sourceRevision: "1", text }],
  },
];

describe("project-scoped erasure", () => {
  it.effect(
    "erases receipts and delivered context for one project revision and keeps other owners",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const commits = yield* DomainCommit.DomainCommit;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const execute = (input: PluginCommandInput) => commits.execute(input, principal);
        const code = (input: PluginCommandInput) =>
          execute(input).pipe(
            Effect.flip,
            Effect.map((error) => error.code),
          );

        const first = command("shared-id", "notes", "save", "1", {
          text: "SECRET-ERASED",
          projectRevision: 0,
        });
        const second = command("second", "notes", "save", "2", {
          text: "SECRET-SECOND",
          projectRevision: 1,
        });
        const otherDomain = command("shared-id", "other", "echo", "1", { text: "OTHER-DOMAIN" });
        const otherProject = command(
          "shared-id",
          "notes",
          "save",
          "1",
          { text: "OTHER-PROJECT", projectRevision: 0 },
          otherScope,
        );
        yield* execute(first);
        yield* execute(second);
        yield* execute(otherDomain);
        expect(yield* code(otherProject)).toBe("command-conflict");
        const foreign = { ...otherProject, commandId: CommandId.make("foreign") };
        yield* execute(foreign);

        const { pluginId: p, domainId, scope: s, commandName, commandVersion, input } = first;
        const plaintext = DomainPlanner.canonicalJson({
          pluginId: p,
          domainId,
          scope: s,
          commandName,
          commandVersion,
          input,
        });
        const [stored] = yield* sql<{ receipt_json: string }>`SELECT receipt_json
          FROM plugin_domain_commands WHERE domain_id = 'notes' AND command_id = 'shared-id'`;
        yield* sql`UPDATE plugin_domain_commands SET receipt_json = ${JSON.stringify({
          ...JSON.parse(stored!.receipt_json),
          fingerprint: plaintext,
        })} WHERE domain_id = 'notes' AND command_id = 'shared-id'`;
        expect((yield* execute(first)).value).toEqual({ text: "SECRET-ERASED" });

        const delivered = yield* deliveries.begin(
          contextRequest("author", scope),
          contextPlan("facts/1", "SECRET-ERASED"),
        );
        yield* deliveries.settle(delivered, "accepted");
        yield* deliveries.begin(
          contextRequest("reader", { ...scope, threadId: readerThreadId }),
          contextPlan("facts/1", "SECRET-ERASED"),
        );
        yield* deliveries.begin(
          contextRequest("other", otherScope),
          contextPlan("facts/1", "OTHER-PROJECT"),
        );

        const unsupported = command("unwritten", "notes", "erase", "1", {
          revision: 1,
          projectRevision: 2,
          writeCollection: false,
        });
        expect(yield* code(unsupported)).toBe("invalid-input");

        yield* execute(
          command("erase-1", "notes", "erase", "1", { revision: 1, projectRevision: 2 }),
        );
        yield* execute(
          command("erase-2", "notes", "erase", "1", { revision: 2, projectRevision: 3 }),
        );

        expect(yield* code(first)).toBe("erased");
        expect(yield* code({ ...first, input: { text: "changed", projectRevision: 0 } })).toBe(
          "command-conflict",
        );
        expect((yield* execute(second)).value).toEqual({ revision: 2 });
        expect((yield* execute(otherDomain)).value).toEqual({ text: "OTHER-DOMAIN" });
        expect((yield* execute(foreign)).value).toEqual({ text: "OTHER-PROJECT" });

        const receipts = JSON.stringify(yield* sql`SELECT * FROM plugin_domain_commands`);
        expect(receipts).not.toContain("SECRET-ERASED");
        expect(receipts).toContain("OTHER-DOMAIN");
        expect(receipts).toContain("OTHER-PROJECT");
        const plans = yield* sql<{ project_id: string; plan_json: string }>`
          SELECT project_id, plan_json FROM plugin_context_deliveries ORDER BY project_id`;
        expect(plans.map((row) => row.plan_json.includes("SECRET-ERASED"))).toEqual([
          false,
          false,
          false,
        ]);
        expect(plans.find((row) => row.project_id === otherProjectId)!.plan_json).toContain(
          "OTHER-PROJECT",
        );
        expect(
          yield* sql`SELECT thread_id, source_id FROM plugin_context_source_tombstones
            ORDER BY thread_id, source_id`,
        ).toEqual([
          { thread_id: threadId, source_id: "facts/1" },
          { thread_id: threadId, source_id: "facts/2" },
          { thread_id: readerThreadId, source_id: "facts/1" },
          { thread_id: readerThreadId, source_id: "facts/2" },
        ]);
        expect(
          yield* deliveries
            .begin(
              contextRequest("reader-later", { ...scope, threadId: readerThreadId }),
              contextPlan("facts/1", "SECRET-ERASED"),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "stale" });
        yield* deliveries.begin(
          contextRequest("other-later", otherScope),
          contextPlan("facts/1", "OTHER-PROJECT"),
        );
      }).pipe(Effect.provide(makeLayer(true))),
  );

  it.effect("resets only matching snapshots across threads and rejects stale completions", () =>
    Effect.gen(function* () {
      yield* seed;
      const commits = yield* DomainCommit.DomainCommit;
      const store = yield* DomainStore.DomainStore;
      const execute = (input: PluginCommandInput) => commits.execute(input, principal);
      const read = (target: PluginOperationScope) =>
        commits.snapshot({ pluginId, domainId: "summary", scope: target });
      yield* execute(command("save", "notes", "save", "2", { text: "source", projectRevision: 0 }));
      yield* execute(command("author", "summary", "echo", "1", { revision: 2 }));
      yield* execute(command("reader", "summary", "echo", "1", { revision: 1 }, reader));
      yield* execute(command("foreign", "summary", "echo", "1", { revision: 1 }, otherScope));
      const original = yield* read(reader);
      const remove = command("remove", "notes", "erase", "1", { revision: 1, projectRevision: 1 });
      for (const target of ["missing", "other", "notes"]) {
        const invalid = command("bad-" + target, "notes", "erase", "1", {
          revision: 1,
          projectRevision: 1,
          target,
        });
        expect((yield* execute(invalid).pipe(Effect.flip)).code).toBe("invalid-input");
      }
      expect(yield* read(reader)).toEqual(original);
      yield* execute(remove);
      expect((yield* execute(remove)).replayed).toBe(true);
      expect(yield* read(reader)).toMatchObject({ revision: 2, state: null });
      expect(yield* read(scope)).toMatchObject({ revision: 1, state: { text: "derived from 2" } });
      expect(yield* read(otherScope)).toMatchObject({
        revision: 1,
        state: { text: "derived from 1" },
      });
      const conflict = yield* store
        .check({
          pluginId,
          domainId: "summary",
          scope: reader,
          commandId: "late",
          commandName: "task.complete",
          commandVersion: "1",
          fingerprint: "late",
          stateVersion: 1,
          expectedRevision: original.revision,
          coreRevisions: [],
          eventIds: [],
          logicalTime: DateTime.formatIso(now),
          plan: plan({ state: original.state }),
        })
        .pipe(Effect.flip);
      expect(conflict.reason).toBe("conflict");
    }).pipe(Effect.provide(makeLayer(true))),
  );

  it.effect("refuses the whole erasure when the host has no context delivery journal", () =>
    Effect.gen(function* () {
      yield* seed;
      const commits = yield* DomainCommit.DomainCommit;
      const sql = yield* SqlClient.SqlClient;
      const saved = command("saved", "notes", "save", "1", { text: "KEPT", projectRevision: 0 });
      yield* commits.execute(saved, principal);
      yield* commits.execute(
        command("reader", "summary", "echo", "1", { revision: 1 }, reader),
        principal,
      );
      const refused = yield* commits
        .execute(
          command("erase", "notes", "erase", "1", { revision: 1, projectRevision: 1 }),
          principal,
        )
        .pipe(Effect.flip);
      expect(refused.code).toBe("unavailable");
      expect(
        yield* commits.snapshot({ pluginId, domainId: "summary", scope: reader }),
      ).toMatchObject({
        revision: 1,
        state: { text: "derived from 1" },
      });
      expect((yield* commits.execute(saved, principal)).value).toEqual({ text: "KEPT" });
      expect(yield* sql`SELECT revision FROM plugin_project_collections`).toEqual([
        { revision: 1 },
      ]);
      expect(yield* sql`SELECT record_key FROM plugin_project_records`).toEqual([
        { record_key: "fact/1" },
      ]);
    }).pipe(Effect.provide(makeLayer(false))),
  );
});
