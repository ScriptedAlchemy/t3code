import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginCommandInput, PluginOperationInput } from "@t3tools/contracts/plugins";
import { PluginScreenCommandResult, PluginScreenView } from "@t3tools/contracts/pluginScreens";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  addNote,
  archiveDomain,
  archiveRelease,
  deleteNote,
  readArchive,
} from "@t3tools/plugin-thread-context/archive-metadata";
import { featurePlugin } from "@t3tools/plugin-thread-context/archive-server";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import { FeatureRuntime, layerFromSelection } from "./FeatureRuntime.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";

const environmentId = EnvironmentId.make("environment:archive");
const scope = { type: "environment" as const, environmentId };
const projectId = ProjectId.make("project:none");
const threadId = ThreadId.make("thread:none");
const release = archiveRelease("https://plugins.example.test/archive/remoteEntry.js");
const reader = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };
const operator = {
  sessionId: "session:operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const decodeView = Schema.decodeUnknownSync(PluginScreenView);
const decodeResult = Schema.decodeUnknownSync(PluginScreenCommandResult);

// The database has no project and no thread, so nothing here can fall back to one.
const layer = layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] }, () =>
  Promise.resolve({ featurePlugin }),
).pipe(
  Layer.provideMerge(DomainCommit.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      EventSink.layerFromStoresWithDomains,
      DomainRegistry.layer,
      TaskRegistry.layer,
      FeatureProjectStorageStore.layer,
      FeatureStateStore.layer,
      SecureRandom.layerWebCrypto,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      DomainStore.layer,
      OrchestrationEventStore.layer,
      EffectOutbox.layer,
      CommandReceiptStore.layer,
      EventStore.layer,
      ProjectStore.layer,
      ProjectionStore.layer,
      ThreadViewers.layer,
      TurnItemPositionStore.layer,
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

const setup = Effect.fn("test.environmentPlugin")(function* () {
  const runtime = yield* FeatureRuntime;
  const commits = yield* DomainCommit.DomainCommit;
  const sql = yield* SqlClient.SqlClient;
  const identity = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: runtime.catalog[0]!.generation!,
    requestId: "request:archive",
    scope,
  };
  const read = (
    screenId: string,
    parameters: PluginScreenRequestParameters = {},
    patch: Partial<PluginOperationInput> = {},
    caller = reader,
  ) =>
    runtime
      .invoke(
        {
          ...identity,
          operationId: readArchive.localId,
          operationVersion: readArchive.version,
          input: { screenId, parameters },
          ...patch,
        },
        caller,
      )
      .pipe(Effect.map(({ value }) => decodeView(value)));
  const run = (
    command: typeof addNote | typeof deleteNote,
    commandId: string,
    parameters: PluginScreenRequestParameters,
    patch: Partial<PluginCommandInput> = {},
    caller = operator,
  ) =>
    commits.execute(
      {
        ...identity,
        domainId: archiveDomain.localId,
        commandName: command.localId,
        commandVersion: command.version,
        commandId: CommandId.make(commandId),
        input: { screenId: "add", parameters },
        ...patch,
      },
      caller,
    );
  const found = (query: string) =>
    read("search", { query, drafts: true }).pipe(
      Effect.map(({ sections }) =>
        (sections[1]?.items ?? []).flatMap((item) =>
          item.kind === "link" ? [{ label: item.label, id: String(item.parameters?.["id"]) }] : [],
        ),
      ),
    );
  const stored = sql<{ project: string; key: string }>`
    SELECT project_id AS project, record_key AS key FROM plugin_project_records`;
  return { runtime, read, run, found, stored, sql };
});
type PluginScreenRequestParameters = Readonly<Record<string, string | boolean>>;

const note = { title: "Rotate keys", text: "Rotate the signing keys in March." };

it.effect("fills an environment screen with no project or thread to name", () =>
  Effect.gen(function* () {
    const { runtime, read, found } = yield* setup();
    expect(runtime.catalog).toMatchObject([
      {
        available: true,
        operations: release.operations,
        screens: release.screens,
        domains: [{ commands: archiveDomain.commands }],
      },
    ]);
    expect((yield* found("deploy")).map(({ label }) => label)).toEqual([
      "Deploy checklist",
      "Cache sizing",
      "Unfinished idea",
    ]);
    // A plugin that knows no languages still answers a client that names its own.
    const input = { screenId: "search", parameters: {} };
    const plain = yield* read("search");
    expect(yield* read("search", {}, { input: { ...input, locale: "pt-BR" } })).toEqual(plain);
    const oversized = { ...input, locale: "x".repeat(36) };
    expect(yield* read("search", {}, { input: oversized }).pipe(Effect.flip)).toMatchObject({
      code: "invalid-input",
    });
    expect(yield* read("note", { id: "gone" }).pipe(Effect.flip)).toMatchObject({
      code: "plugin-error",
      pluginError: { message: "This note is no longer in the archive." },
    });
    for (const [patch, code] of [
      [{ scope: { environmentId, projectId, threadId } }, "invalid-scope"],
      [{ scope: { type: "project", environmentId, projectId } }, "invalid-scope"],
      [{ scope: { ...scope, environmentId: EnvironmentId.make("other") } }, "invalid-scope"],
      [{ scope: { ...scope, projectId } }, "invalid-input"],
    ] as const)
      expect((yield* read("search", {}, patch as never).pipe(Effect.flip)).code).toBe(code);
    expect((yield* read("search", {}, {}, { ...reader, scopes: [] }).pipe(Effect.flip)).code).toBe(
      "forbidden",
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("saves in the environment once, however often the same command is sent", () =>
  Effect.gen(function* () {
    const { run, read, found, stored, sql } = yield* setup();
    const first = yield* run(addNote, "add:1", note);
    expect(first).toMatchObject({ revision: 0, replayed: false });
    expect(decodeResult(first.value)).toEqual({ message: "Note added." });
    expect(yield* run(addNote, "add:1", note)).toEqual({ ...first, replayed: true });
    const [saved] = yield* found("signing");
    expect(saved?.label).toBe(note.title);
    expect(yield* stored).toEqual([{ project: "", key: saved!.id }]);

    // An ID names one change by one caller.
    for (const [parameters, caller] of [
      [{ ...note, title: "Other" }, operator],
      [note, { ...operator, sessionId: "session:another" }],
    ] as const)
      expect(yield* run(addNote, "add:1", parameters, {}, caller).pipe(Effect.flip)).toMatchObject({
        code: "command-conflict",
      });
    expect(yield* run(addNote, "add:empty", { title: " " }).pipe(Effect.flip)).toMatchObject({
      code: "refused",
      pluginError: { message: "Enter a title and some text." },
    });
    yield* run(addNote, "add:2", note);
    expect(yield* stored).toHaveLength(2);

    // Deleting a project clears that project's records, and never these.
    yield* sql`DELETE FROM projection_projects`;
    expect(yield* found("signing")).toHaveLength(2);
    expect((yield* read("note", { id: saved!.id })).title).toBe(note.title);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a change from the wrong caller, environment or scope", () =>
  Effect.gen(function* () {
    const { run, stored } = yield* setup();
    const elsewhere = { ...scope, environmentId: EnvironmentId.make("other") };
    for (const [patch, caller, code] of [
      [{}, reader, "forbidden"],
      [{ scope: elsewhere }, operator, "invalid-scope"],
      [{ scope: { type: "project", environmentId, projectId } }, operator, "invalid-scope"],
      [{ scope: { environmentId, projectId, threadId } }, operator, "invalid-scope"],
      [{ scope: { ...scope, projectId } }, operator, "invalid-input"],
      [{ expectedRevision: 0 }, operator, "invalid-input"],
      [{ generation: "obsolete" }, operator, "incompatible"],
    ] as const)
      expect([
        patch,
        (yield* run(addNote, "add:refused", note, patch as never, caller).pipe(Effect.flip)).code,
      ]).toEqual([patch, code]);
    expect(yield* stored).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("deletes only after a confirmation, and answers a retry without another", () =>
  Effect.gen(function* () {
    const { run, found, stored } = yield* setup();
    yield* run(addNote, "add:1", note);
    const { id } = (yield* found("signing"))[0]!;
    expect(yield* run(deleteNote, "delete:1", { id }).pipe(Effect.flip)).toMatchObject({
      code: "forbidden",
      confirmationRequired: true,
    });
    expect(yield* stored).toHaveLength(1);

    const deleted = yield* run(deleteNote, "delete:1", { id }, { confirmed: true });
    expect(decodeResult(deleted.value)).toEqual({ message: "Note deleted.", close: true });
    expect(yield* stored).toEqual([]);
    expect(yield* run(deleteNote, "delete:1", { id })).toEqual({ ...deleted, replayed: true });
    expect(
      yield* run(deleteNote, "delete:2", { id }, { confirmed: true }).pipe(Effect.flip),
    ).toMatchObject({ code: "refused" });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "environment-plugin-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "environment-plugin-test", version: "1" },
  },
  getClient: Effect.die("Unexpected client request"),
});
const agent = (
  access: "read-only" | "approval-required" | "full-access",
  linked = false,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "client:agent",
  thread: undefined,
  client: { sessionId: "client:agent", label: "Agent", access, ...(linked && { linked }) },
});

it.effect("lets only an agent with full access change the environment", () =>
  Effect.gen(function* () {
    const { runtime, found, stored } = yield* setup();
    const server = yield* Layer.build(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(liveThreadsLayer),
      ),
    ).pipe(Effect.map(Context.get(McpServer.McpServer)));
    const call = (
      localId: string,
      args: Record<string, unknown>,
      caller = agent("full-access"),
    ): Effect.Effect<unknown> =>
      server
        .callTool({
          name: runtime.tools.find((tool) => tool.declaration.localId === localId)!.name,
          arguments: args,
        })
        .pipe(
          Effect.map(({ content: [part] }) => JSON.parse(part?.type === "text" ? part.text : "")),
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.catch((error) => Effect.succeed({ protocolError: error.message })),
        );
    const add = { commandId: "agent:add", input: { screenId: "add", parameters: note } };

    for (const access of ["read-only", "approval-required"] as const) {
      expect(yield* call("add-note", add, agent(access))).toMatchObject({
        code: "capability_denied",
      });
      expect(
        yield* call(
          "archive",
          { input: { screenId: "search", parameters: { query: "cache" } } },
          agent(access),
        ),
      ).toMatchObject({ value: { sections: [{}, { title: "Results" }] } });
    }
    expect(yield* call("add-note", add, agent("full-access", true))).toHaveProperty(
      "protocolError",
    );
    expect(yield* stored).toEqual([]);

    expect(yield* call("add-note", add)).toMatchObject({
      commandId: "agent:add",
      value: { message: "Note added." },
      replayed: false,
    });
    expect(yield* call("add-note", add)).toMatchObject({ replayed: true });
    expect(yield* stored).toHaveLength(1);

    const { id } = (yield* found("signing"))[0]!;
    const remove = {
      commandId: "agent:delete",
      input: { screenId: "note", parameters: { id } },
    };
    expect(yield* call("delete-note", remove)).toMatchObject({
      code: "forbidden",
      confirmationRequired: true,
    });
    expect(yield* stored).toHaveLength(1);
    expect(yield* call("delete-note", { ...remove, confirmed: true })).toMatchObject({
      value: { message: "Note deleted." },
    });
    expect(yield* stored).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
