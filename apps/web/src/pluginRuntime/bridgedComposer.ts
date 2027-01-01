import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type {
  PluginRuntimeComposer,
  PluginRuntimeComposerThread,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type {
  ComposerActions,
  ComposerSnapshot,
  ComposerThreadSnapshot,
} from "@t3tools/plugin-api/ui";

type Scope = {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
};

/** The native composer as plugin-api's composer snapshot. */
export function composerSnapshotOf(
  scope: Scope,
  composer: PluginRuntimeComposer,
): ComposerSnapshot {
  const { planModeAvailable: _planModeAvailable, ...fields } = composer;
  return Object.freeze({
    ...fields,
    environmentId: scope.environmentId,
    projectId: scope.projectId,
    threadId: scope.threadId,
  });
}

/** Native composers do not share the thread's context window with plugins. */
export const composerThreadOf = (
  thread: PluginRuntimeComposerThread | null,
): ComposerThreadSnapshot =>
  Object.freeze({
    contextWindow: null,
    proposedPlan: thread?.proposedPlan ?? null,
    compaction: thread?.compaction ?? null,
    canStartTurn: thread?.canStartTurn ?? false,
  });

const answered = (result: unknown) =>
  typeof result === "object" && result !== null && "ok" in result && result.ok === true;

/**
 * Plugin-api's composer actions over the native composer. Each goes to the host, which applies it
 * to the native draft by the same rules web's composer applies; what the latest snapshot already
 * rules out is refused here at once, as web's composer refuses it.
 */
export function bridgedComposerActions(
  read: () => {
    readonly composer: PluginRuntimeComposer;
    readonly thread: PluginRuntimeComposerThread | null;
  },
  edit: (request: () => Promise<unknown>) => boolean,
  bridge: Pick<PluginRuntimeClient, "request">,
): ComposerActions {
  const revision = (options?: { readonly expectedRevision?: number }) =>
    options?.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision };
  return {
    supportsExpectedRevision: true,
    appendText: (text, options) =>
      edit(() => bridge.request("composer.appendText", { text, ...revision(options) })),
    replaceText: (text, options) =>
      edit(() => bridge.request("composer.replaceText", { text, ...revision(options) })),
    requestSubmit: (options) =>
      edit(() => bridge.request("composer.requestSubmit", revision(options))),
    requestInteractionMode: (mode, options) =>
      (mode === "default" || read().composer.planModeAvailable) &&
      edit(() => bridge.request("composer.requestInteractionMode", { mode, ...revision(options) })),
    requestModelSelection: (choice, options) =>
      read().composer.availableModels.some(
        (model) => model.instanceId === choice.instanceId && model.model === choice.model,
      ) &&
      edit(() =>
        bridge.request("composer.requestModelSelection", {
          choice: { instanceId: choice.instanceId, model: choice.model },
          ...revision(options),
        }),
      ),
    requestCompact: () => {
      const compaction = read().thread?.compaction ?? null;
      return (
        compaction !== null &&
        compaction.disabledReason === null &&
        edit(() => bridge.request("composer.requestCompact", {}))
      );
    },
    // Settles with the host's answer, which waits for the server to take the turn.
    startTurn: async (request) => {
      const answer = bridge.request("composer.startTurn", {
        text: request.text,
        ...(request.interactionMode === undefined
          ? {}
          : { interactionMode: request.interactionMode }),
        ...(request.implementsPlanId === undefined
          ? {}
          : { implementsPlanId: request.implementsPlanId }),
        ...(request.newThread === undefined ? {} : { newThread: request.newThread }),
      });
      edit(() => answer);
      return answered(await answer);
    },
  };
}
