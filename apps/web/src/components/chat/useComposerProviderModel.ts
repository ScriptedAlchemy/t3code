import {
  type DraftId,
  type shownSendSettings,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  NO_PROVIDER_MODEL_SELECTION,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "../../providerInstances";
import { type UnifiedSettings } from "@t3tools/contracts/settings";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import { resolveComposerProviderSelection } from "../ChatView.logic";

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

/**
 * The provider instances the composer offers, which one is selected, and the model and options
 * the draft resolves to on it. The draft store is read first so every derivation follows the only
 * hook here; in the composer body they would straddle its later hooks and lose their cache.
 */
export function useComposerProviderModel(
  input: Omit<
    Parameters<typeof resolveComposerProviderSelection>[0],
    "entries" | "providerInstances"
  > & {
    readonly providerStatuses: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly activeProjectId: ProjectId | null;
    readonly threadRef: ScopedThreadRef | DraftId;
    readonly threadModelSelection: ModelSelection | null | undefined;
    readonly projectModelSelection: ModelSelection | null | undefined;
    readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
    readonly threadStarted: boolean;
    readonly returnedSettings?: ReturnType<typeof shownSendSettings> | undefined;
  },
) {
  const {
    providerStatuses,
    settings,
    activeProjectId,
    threadRef,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState,
    candidateInstanceIds,
    lockedProvider,
    lockedInstanceId,
    threadStarted,
  } = input;
  const threadDraft = useComposerDraftModelState(threadRef);
  const providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry> = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProjectId,
  );
  function resolve(draftModelState: typeof threadDraft, baseSelection = threadModelSelection) {
    const selection = resolveComposerProviderSelection({
      entries: providerInstanceEntries,
      providerInstances: settings.providerInstances,
      candidateInstanceIds: [
        draftModelSelectionApplies(draftModelState, threadStarted)
          ? draftModelState.activeProvider
          : null,
        ...candidateInstanceIds,
      ],
      lockedProvider,
      lockedInstanceId,
    });
    const selectedInstanceId =
      selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
    const selectedProvider: ProviderDriverKind =
      selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
    const modelState = deriveEffectiveComposerModelState({
      draft: draftModelState,
      threadStarted,
      providers: providerStatuses,
      selectedProvider,
      selectedInstanceId,
      requestedInstanceId: selection.requestedInstanceId,
      threadModelSelection: baseSelection,
      projectModelSelection,
      settings,
    });
    const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
    const composerProviderState = getComposerProviderState({
      provider: selectedProvider,
      model: modelState.selectedModel,
      models: selectedProviderModels,
      promptInjectionState,
      modelOptions: modelState.modelOptions?.[selectedInstanceId],
      planModeEnabled: settings.planModeEnabled,
    });
    return {
      providerInstanceEntries,
      ...selection,
      selectedInstanceId,
      selectedProvider,
      selectedProviderModels,
      composerModelOptions: modelState.modelOptions,
      selectedModel: modelState.selectedModel,
      composerProviderState,
    };
  }
  const returned = input.returnedSettings;
  const own = resolve(threadDraft);
  if (!returned) return { ...own, threadModel: null };
  // No options on a saved model means none. Do not inherit later thread options for that model.
  const saved = returned.activeProvider
    ? returned.modelSelectionByProvider[returned.activeProvider]
    : undefined;
  return { ...resolve({ ...returned, modelSelectionExplicit: true }, saved), threadModel: own };
}
