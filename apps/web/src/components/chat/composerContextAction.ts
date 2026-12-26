import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ComposerContextId,
  ComposerContextRecord,
  PluginContextPrepared,
  PluginContextRecord,
  type OrchestrationMessageContext,
  type PluginContextSource,
} from "@t3tools/contracts/composerContext";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginSearchQuery } from "@t3tools/plugin-api/ui";
import type { RegisteredContextCodec } from "@t3tools/plugin-api/ui-registry";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  hasUnavailablePluginContext,
  pluginContextMatchesScope,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createHostFeatureClient } from "~/federation/featureClient";
import { createFeatureClientLifetime } from "~/federation/featureClientLifetime";
import { getUiComposition } from "~/federation/uiComposition";
import { copyablePluginContextRecord } from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "../plugins/workspaceRuntimeRequests";
import { type ComposerContextDraft, isComposerContextDraft } from "./composerContextDraft";

type Choice = { readonly label: string; readonly reference: string };

const decodePrepared = Schema.decodeUnknownSync(PluginContextPrepared, {
  onExcessProperty: "error",
});
const isContextRecord = Schema.is(ComposerContextRecord);
const isPluginContextRecord = Schema.is(PluginContextRecord);
const unavailable = () => new Error("Composer context unavailable.");
// An unsent draft must not retain a disconnected transport or a disposed plugin registry.
const liveOwners = new WeakMap<
  ComposerContextDraft,
  {
    readonly session: WeakRef<object>;
    readonly registry: WeakRef<object>;
    readonly instanceId: number;
  }
>();

/** Pins one registered codec to the live session, permissions, project, thread and release. */
function bindContextCodec(scope: PluginOperationScope, entry: RegisteredContextCodec) {
  const { environmentId, projectId, threadId } = scope;
  const boundScope = Object.freeze({ environmentId, projectId, threadId });
  const { codec, pluginId, releaseId, schemaVersion } = entry;
  const registry = getUiComposition();
  const session = readRuntimeRequestSession(environmentId);
  const project = readProject(boundScope);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const thread = readThreadShell(threadRef);
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const readSessionId = () =>
    AsyncResult.getOrElse(
      appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
      () => null,
    )?.sessionId;
  const sessionId = readSessionId();
  const config = appAtomRegistry.get(configAtom);
  const generation = workspaceRuntimeRequestGeneration(config, boundScope, entry);
  if (!session || !sessionId || !generation || !project || !thread) return null;
  const pin = {
    scope: boundScope,
    pluginId,
    releaseId,
    generation,
    schemaVersion,
    codecId: entry.id,
    sessionId,
    projectCreatedAt: project.createdAt,
    threadCreatedAt: thread.createdAt,
    workspaceRoot: project.workspaceRoot,
    worktreePath: thread.worktreePath,
  };
  const current = () => {
    const active = readThreadShell(threadRef);
    const live = readProject(boundScope);
    return (
      active?.projectId === projectId &&
      active.archivedAt == null &&
      !active.hasPendingApprovals &&
      !active.hasPendingUserInput &&
      active.createdAt === pin.threadCreatedAt &&
      active.worktreePath === pin.worktreePath &&
      !!live &&
      !live.isScratch &&
      live.archivedAt == null &&
      live.createdAt === pin.projectCreatedAt &&
      live.workspaceRoot === pin.workspaceRoot &&
      readSessionId() === sessionId &&
      readRuntimeRequestSession(environmentId) === session &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
      getUiComposition() === registry &&
      registry
        .getSnapshot()
        .contextCodecs.some(
          (item) =>
            item.id === entry.id && item.instanceId === entry.instanceId && item.codec === codec,
        ) &&
      workspaceRuntimeRequestGeneration(appAtomRegistry.get(configAtom), boundScope, entry) ===
        generation
    );
  };
  if (!current()) return null;

  const registration = {
    session: new WeakRef(session),
    registry: new WeakRef(registry),
    instanceId: entry.instanceId,
  };
  async function run<T>(
    signal: AbortSignal,
    operation: (invoke: PluginSearchQuery, signal: AbortSignal) => Promise<T>,
  ) {
    if (signal.aborted || !current()) throw unavailable();
    const lifetime = createFeatureClientLifetime(current);
    const client = createHostFeatureClient(
      boundScope,
      session,
      config,
      true,
      false,
      lifetime,
      false,
      undefined,
      pluginId,
    );
    const identity = {
      pluginId,
      releaseId,
      hostApiVersion: featureHostCompatibility.hostApiVersion,
    };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const invoke: PluginSearchQuery = async (read, input) => {
      if (
        deadline.aborted ||
        !lifetime.isActive() ||
        read.scope !== "thread" ||
        read.access !== "read"
      )
        return { ok: false, code: "forbidden", retryable: false };
      return client.invoke(identity, read, input, { scope: boundScope, signal: deadline });
    };
    // A codec can keep a read callback or ignore cancellation. Bound both the read and our wait.
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(unavailable());
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      const result = await Promise.race([operation(invoke, deadline), cancelled.promise]);
      if (deadline.aborted || !current()) throw unavailable();
      return result;
    } finally {
      deadline.removeEventListener("abort", cancel);
      lifetime.dispose();
    }
  }
  return { pin, current, run, registration };
}

export function bindComposerContext(scope: PluginOperationScope, entry: RegisteredContextCodec) {
  const { codec } = entry;
  const { action } = codec;
  if (
    !action ||
    typeof action.search !== "function" ||
    typeof action.label !== "string" ||
    !action.label.trim() ||
    action.label.length > 200
  )
    return null;
  const searchAction = action.search;
  const owner = bindContextCodec(scope, entry);
  if (!owner) return null;
  const { pin, current, run, registration } = owner;
  const { scope: boundScope, releaseId } = pin;
  async function search(query: string, signal: AbortSignal): Promise<readonly Choice[]> {
    if (!query.trim() || query.length > 256) return [];
    const choices = await run(signal, (invoke, signal) =>
      searchAction({ scope: boundScope, query: query.trim(), invoke, signal }),
    );
    if (!Array.isArray(choices) || choices.length > 10) throw unavailable();
    return choices.map(({ label, reference }) => {
      if (
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 200 ||
        typeof reference !== "string" ||
        !reference ||
        reference.length > 2048
      )
        throw unavailable();
      return { label, reference };
    });
  }
  const prepare = (choice: Choice, signal: AbortSignal) =>
    run(signal, async (invoke, signal) => {
      codec.decode(choice.reference);
      const value = await codec.prepare(choice.reference, { scope: boundScope, invoke, signal });
      return decodePrepared({ text: value.text, sources: value.sources, releaseId });
    });
  async function select(choice: Choice, signal: AbortSignal) {
    const prepared = await prepare(choice, signal);
    const draft = { ...pin, ...choice, command: prepared.text, source: prepared.sources[0] };
    if (prepared.sources.length !== 1 || !isComposerContextDraft(draft)) throw unavailable();
    liveOwners.set(draft, registration);
    return draft;
  }
  /** The same choice as part of a longer message. Its preview only shows; a send reads it again. */
  async function selectInline(choice: Choice, signal: AbortSignal): Promise<PluginContextRecord> {
    const prepared = await prepare(choice, signal);
    const record = {
      version: 1,
      kind: "plugin",
      contextId: ComposerContextId.make(randomUUID()),
      label: choice.label.trim(),
      pluginId: pin.pluginId,
      codecId: pin.codecId.slice(pin.pluginId.length + 1),
      schemaVersion: pin.schemaVersion,
      required: true,
      scope: boundScope,
      scopePolicy: "block",
      sources: prepared.sources,
      payload: choice.reference,
      prepared,
    };
    if (!isPluginContextRecord(record)) throw unavailable();
    return record;
  }
  return { pin, current, search, select, selectInline };
}

export function resolveComposerContext(scope: PluginOperationScope, draft: ComposerContextDraft) {
  if (
    !isComposerContextDraft(draft) ||
    draft.scope.environmentId !== scope.environmentId ||
    draft.scope.projectId !== scope.projectId ||
    draft.scope.threadId !== scope.threadId
  )
    return null;
  const registry = getUiComposition();
  const entry = registry.getSnapshot().contextCodecs.find((item) => item.id === draft.codecId);
  const original = liveOwners.get(draft);
  if (
    original &&
    (original.registry.deref() !== registry ||
      original.instanceId !== entry?.instanceId ||
      original.session.deref() !== readRuntimeRequestSession(scope.environmentId))
  )
    return null;
  const owner = entry && bindComposerContext(scope, entry);
  if (!owner) return null;
  const { pin } = owner;
  if (
    pin.pluginId !== draft.pluginId ||
    pin.releaseId !== draft.releaseId ||
    pin.generation !== draft.generation ||
    pin.schemaVersion !== draft.schemaVersion ||
    pin.sessionId !== draft.sessionId ||
    pin.projectCreatedAt !== draft.projectCreatedAt ||
    pin.threadCreatedAt !== draft.threadCreatedAt ||
    pin.workspaceRoot !== draft.workspaceRoot ||
    pin.worktreePath !== draft.worktreePath
  )
    return null;
  return owner;
}

export async function prepareComposerContext(
  scope: PluginOperationScope,
  draft: ComposerContextDraft,
  signal: AbortSignal,
) {
  const owner = resolveComposerContext(scope, draft);
  if (!owner) throw unavailable();
  const fresh = await owner.select({ label: draft.label, reference: draft.reference }, signal);
  const { source, command, pluginId, releaseId, generation, schemaVersion, codecId } = fresh;
  if (
    !owner.current() ||
    command !== draft.command ||
    source.sourceId !== draft.source.sourceId ||
    source.sourceRevision !== draft.source.sourceRevision
  )
    throw unavailable();
  const context: OrchestrationMessageContext = {
    version: 1,
    records: [
      {
        kind: "plugin",
        version: 1,
        contextId: ComposerContextId.make("plugin"),
        label: draft.label,
        payload: {
          pluginId,
          releaseId,
          generation,
          schemaVersion,
          codecId,
          scope: fresh.scope,
          sources: [source],
        },
      },
    ],
  };
  return { context, command, current: owner.current };
}

/** Null when any inline record or reference lacks what this thread needs to prepare it now. */
export function resolveInlineComposerContexts(
  scope: PluginOperationScope,
  prompt: string,
  records: ReadonlyArray<PluginContextRecord>,
) {
  const referenced = new Set(
    collectComposerContextReferences(prompt).flatMap((ref) =>
      ref.kind === "plugin" ? [ref.contextId] : [],
    ),
  );
  if (
    new Set(records.map((record) => record.contextId)).size !== records.length ||
    records.some((record) => !referenced.has(record.contextId)) ||
    hasUnavailablePluginContext(
      prompt,
      records.map((record) => ({ ...record, required: false })),
    )
  )
    return null;
  const { contextCodecs } = getUiComposition().getSnapshot();
  const bindings = [];
  for (const record of records) {
    if (record.scopePolicy !== "retain" && !pluginContextMatchesScope(record.scope, scope))
      return null;
    const entry = contextCodecs.find(
      (item) =>
        item.pluginId === record.pluginId &&
        item.id === `${record.pluginId}/${record.codecId}` &&
        item.schemaVersion === record.schemaVersion,
    );
    const owner = entry ? bindContextCodec(scope, entry) : null;
    if (!entry || !owner) {
      // Only an absent codec makes optional context droppable; a refused one still blocks.
      if (entry || record.required) return null;
      bindings.push({ record, live: null });
      continue;
    }
    bindings.push({ record, live: { owner, codec: entry.codec } });
  }
  return bindings;
}

/**
 * Admits a pasted record under the live checks a send makes in this thread. The clipboard grants
 * nothing: the copy gets a new id, loses any prepared text, and is read again on send.
 */
export function admitPastedComposerContext(
  scope: PluginOperationScope,
  pasted: PluginContextRecord,
): PluginContextRecord | null {
  const record = {
    ...copyablePluginContextRecord(pasted),
    contextId: ComposerContextId.make(randomUUID()),
  };
  const prompt = formatComposerContextReference(record);
  const binding = resolveInlineComposerContexts(scope, prompt, [record])?.[0];
  if (!binding?.live) return null;
  try {
    binding.live.codec.decode(structuredClone(record.payload));
  } catch {
    return null;
  }
  return record;
}

const sameSources = (
  before: ReadonlyArray<PluginContextSource>,
  after: ReadonlyArray<PluginContextSource>,
) =>
  before.length === after.length &&
  before.every(
    (source, index) =>
      source.sourceId === after[index]?.sourceId &&
      source.sourceRevision === after[index]?.sourceRevision,
  );

/** Reads every inline record through its live codec. One failure cancels the rest. */
async function readInlineComposerContexts(
  scope: PluginOperationScope,
  prompt: string,
  records: ReadonlyArray<PluginContextRecord>,
  signal: AbortSignal,
) {
  const bindings = resolveInlineComposerContexts(scope, prompt, records);
  if (!bindings) throw unavailable();
  const siblings = new AbortController();
  const active = AbortSignal.any([signal, siblings.signal]);
  const current = () => bindings.every(({ live }) => !live || live.owner.current());
  try {
    const reads = await Promise.all(
      bindings.map(async ({ record, live }) => {
        if (!live) return { record, fresh: null };
        const { pin, run } = live.owner;
        const prepared = await run(active, async (invoke, signal) => {
          const payload = structuredClone(record.payload);
          live.codec.decode(payload);
          const value = await live.codec.prepare(payload, { scope: pin.scope, invoke, signal });
          return decodePrepared({
            text: value.text,
            sources: value.sources,
            releaseId: pin.releaseId,
          });
        });
        return { record, fresh: { pin, prepared } };
      }),
    );
    if (signal.aborted || !current()) throw unavailable();
    return { reads, current };
  } finally {
    siblings.abort();
  }
}

/** Prepares every inline record again for one send. Draft payloads never enter the receipts. */
export async function prepareInlineComposerContexts(
  scope: PluginOperationScope,
  prompt: string,
  records: ReadonlyArray<PluginContextRecord>,
  signal: AbortSignal,
) {
  const { reads, current } = await readInlineComposerContexts(scope, prompt, records, signal);
  const receipts = reads.map(({ record, fresh }): ComposerContextRecord => {
    const { pluginId, codecId, schemaVersion, contextId, label } = record;
    const base = { kind: "plugin" as const, version: 1 as const, contextId, label };
    if (!fresh) return { ...base, payload: { pluginId, codecId, schemaVersion } };
    const { pin, prepared } = fresh;
    if (!sameSources(record.sources, prepared.sources)) throw unavailable();
    const receipt = {
      ...base,
      payload: {
        pluginId,
        codecId,
        schemaVersion,
        generation: pin.generation,
        scope: pin.scope,
        prepared,
      },
    };
    // The server drops records it cannot decode, so an oversized one must stop the send.
    if (!isContextRecord(receipt)) throw unavailable();
    return receipt;
  });
  return { records: receipts, current };
}

/**
 * Accepts the current revision of the same sources after an explicit request. It never widens a
 * record's scope or swaps its sources, and the next send still prepares and checks it again.
 */
export async function reattachInlineComposerContexts(
  scope: PluginOperationScope,
  prompt: string,
  records: ReadonlyArray<PluginContextRecord>,
  signal: AbortSignal,
) {
  const { reads, current } = await readInlineComposerContexts(scope, prompt, records, signal);
  const reattached = reads.map(({ record, fresh }): PluginContextRecord => {
    if (!fresh) return record;
    const { sources } = fresh.prepared;
    if (
      sources.length !== record.sources.length ||
      sources.some((source, index) => source.sourceId !== record.sources[index]?.sourceId)
    )
      throw unavailable();
    return { ...record, sources, prepared: fresh.prepared };
  });
  const text = reads.flatMap(({ fresh }) => fresh?.prepared.text ?? []).join("\n\n");
  return { records: reattached, text, current };
}
