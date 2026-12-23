import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ComposerContextId,
  PluginContextPrepared,
  type OrchestrationMessageContext,
  type PluginOperationScope,
} from "@t3tools/contracts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginSearchQuery } from "@t3tools/plugin-api/ui";
import type { RegisteredContextCodec } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { createHostFeatureClient } from "~/federation/featureClient";
import { createFeatureClientLifetime } from "~/federation/featureClientLifetime";
import { getUiComposition } from "~/federation/uiComposition";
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

export function bindComposerContext(scope: PluginOperationScope, entry: RegisteredContextCodec) {
  const { environmentId, projectId, threadId } = scope;
  const boundScope = Object.freeze({ environmentId, projectId, threadId });
  const { codec, pluginId, releaseId, schemaVersion } = entry;
  const { action } = codec;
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
  if (
    !session ||
    !sessionId ||
    !generation ||
    !project ||
    !thread ||
    !action ||
    typeof action.search !== "function" ||
    typeof action.label !== "string" ||
    !action.label.trim() ||
    action.label.length > 200
  )
    return null;
  const searchAction = action.search;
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
  async function select(choice: Choice, signal: AbortSignal) {
    const prepared = await run(signal, async (invoke, signal) => {
      codec.decode(choice.reference);
      const value = await codec.prepare(choice.reference, { scope: boundScope, invoke, signal });
      return decodePrepared({ text: value.text, sources: value.sources, releaseId });
    });
    const draft = { ...pin, ...choice, command: prepared.text, source: prepared.sources[0] };
    if (prepared.sources.length !== 1 || !isComposerContextDraft(draft)) throw unavailable();
    liveOwners.set(draft, registration);
    return draft;
  }
  return { pin, current, search, select };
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
