import type { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  isProviderTextGenerationCapable,
  isProviderCheckoutInvestigationCapable,
  type TextGenerationOperation,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  textGeneratorForSelection,
  type UnifiedSettings,
  type ClientSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { isModelEvaluationJudge } from "@t3tools/client-runtime/modelEvaluations";
import { msg, useGT, useMessages } from "gt-react";
import { chooseSeparateModel } from "@t3tools/client-runtime/provider-instance-settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Equal from "effect/Equal";

import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  readEnvironmentProviders,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../state/environments";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

const OPERATION_LABELS: Record<TextGenerationOperation, string> = {
  generateCommitMessage: msg("commit messages"),
  generatePrContent: msg("pull request descriptions"),
  generateBranchName: msg("branch names"),
  generateThreadTitle: msg("thread titles"),
  generateReviewGuide: msg("review guides"),
  generateTranscriptionPostProcessing: msg("dictation cleanup"),
  generateModelEvaluation: msg("model evaluations"),
};

type ModelSettingKey = Extract<keyof ServerSettings, `${string}ModelSelection`>;

const isModelSettingKey = (key: string): key is ModelSettingKey => key.endsWith("ModelSelection");

/** What a model picked for a setting has to be able to write. */
const SETTING_OPERATIONS: Partial<Record<ModelSettingKey, readonly TextGenerationOperation[]>> = {
  textGenerationModelSelection: [
    "generateCommitMessage",
    "generatePrContent",
    "generateBranchName",
    "generateThreadTitle",
  ],
  sourceControlWriterModelSelection: [
    "generateCommitMessage",
    "generatePrContent",
    "generateBranchName",
  ],
  reviewGuideModelSelection: ["generateReviewGuide"],
  speechPostProcessingModelSelection: ["generateTranscriptionPostProcessing"],
  modelEvaluationModelSelection: ["generateModelEvaluation"],
};

function modelProblem(
  { settings, projectId }: ScopedSettingsTarget,
  providers: readonly ServerProvider[] | undefined,
  key: ModelSettingKey,
  { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly driver: ProviderDriverKind | undefined;
  },
  clientSettings: ClientSettings,
): "unavailable" | "needs-coding-agent" | TextGenerationOperation | null {
  const textGeneration = key !== "defaultModelSelection" && key !== "fallbackModelSelection";
  if (textGeneration) {
    const shownGenerator = textGeneratorForSelection(source.settings, instanceId);
    const generator = textGeneratorForSelection(settings, instanceId);
    if (shownGenerator !== undefined || generator !== undefined) {
      if (key === "reviewGuideModelSelection") return "needs-coding-agent";
      // Only the shown environment's model list is loaded; elsewhere it must reach the same API.
      return !generator?.enabled ||
        generator.kind !== shownGenerator?.kind ||
        generator.baseUrl !== shownGenerator.baseUrl
        ? "unavailable"
        : null;
    }
  }
  if (!providers) return null;
  const eligibleProviders =
    key === "reviewGuideModelSelection"
      ? providers.filter(isProviderCheckoutInvestigationCapable)
      : providers;
  const entry = applyProviderInstanceSettings(
    deriveProviderInstanceEntries(eligibleProviders),
    settings,
    projectId,
  ).find((option) => option.instanceId === instanceId);
  const optionsForInstance = textGeneration
    ? getTextGenerationModelOptionsByInstance
    : getCustomModelOptionsByInstance;
  const options = optionsForInstance(
    mergeEnvironmentSettings(settings, clientSettings),
    eligibleProviders,
  ).get(instanceId);
  if (
    !entry?.enabled ||
    !entry.isAvailable ||
    (source.driver !== undefined && entry.driverKind !== source.driver) ||
    !options?.some((option) => option.slug === model && !option.isUnavailable)
  ) {
    return "unavailable";
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    SETTING_OPERATIONS[key]?.find((operation) =>
      operation === "generateModelEvaluation"
        ? provider === undefined || !isModelEvaluationJudge(provider)
        : provider !== undefined && !isProviderTextGenerationCapable(provider, operation),
    ) ?? null
  );
}

/** The targets that cannot run a model `patch` sets, read when it is saved. */
export function targetsLackingModel(
  targets: readonly ScopedSettingsTarget[],
  source: ScopedSettingsTarget,
  patch: ServerSettingsPatch,
): readonly ScopedSettingsTarget[] {
  return Object.keys(patch)
    .filter(isModelSettingKey)
    .flatMap((key) => {
      const { instanceId, model } = patch[key] ?? {};
      // A reset goes everywhere: a server without the default model falls back by itself.
      if (
        instanceId === undefined ||
        model === undefined ||
        Equal.equals(patch[key], DEFAULT_SERVER_SETTINGS[key])
      ) {
        return [];
      }
      const driver = readEnvironmentProviders(source.environmentId)?.find(
        (provider) => provider.instanceId === instanceId,
      )?.driver;
      return targets.filter(
        (target) =>
          modelProblem(
            target,
            readEnvironmentProviders(target.environmentId),
            key,
            { instanceId, model },
            { settings: source.settings, driver },
            getClientSettings(),
          ) !== null,
      );
    });
}

/** `chooseSeparateModel` over the selected environments: `preferred`, then each ready provider's. */
export function separateModelSeed(input: {
  readonly key: ModelSettingKey;
  readonly targets: readonly ScopedSettingsTarget[];
  readonly source: ScopedSettingsTarget | null;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
  readonly entries: readonly ProviderInstanceEntry[];
  readonly preferred: ModelSelection;
}): ModelSelection {
  const { key, targets, source, settings, providers, entries, preferred } = input;
  if (source === null) return preferred;
  const ready = new Set(
    entries.filter(isProviderInstancePickerReady).map((entry) => entry.instanceId),
  );
  return chooseSeparateModel({
    candidates: [
      preferred,
      ...providers
        .filter((provider) => ready.has(provider.instanceId))
        .map((provider) => resolveAppModelSelectionState(settings, [provider])),
    ],
    shownTarget: source,
    targetsLacking: (selection) => targetsLackingModel(targets, source, { [key]: selection }),
  });
}

/** Why no selected environment can run a model. Saving skips the ones that lack it. */
export function useScopedModelDisabledReason(
  key: ModelSettingKey,
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
) {
  const gt = useGT();
  const messages = useMessages();
  const { targets } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    const driver = entries.find((entry) => entry.instanceId === instanceId)?.driverKind;
    const problems = targets.map((target) =>
      modelProblem(
        target,
        providersByEnvironment.get(target.environmentId),
        key,
        { instanceId, model },
        { settings, driver },
        settings,
      ),
    );
    const first = targets[0];
    const problem = problems[0];
    if (first === undefined || problem == null || problems.includes(null)) return null;
    if (problem === "needs-coding-agent") return gt`Choose a coding agent for this setting.`;
    if (problem === "unavailable") {
      return targets.length > 1
        ? gt`This model is unavailable on ${{ environment: first.label }}. Select that environment to choose its model separately.`
        : gt`This model is unavailable on ${{ environment: first.label }}. Choose another model.`;
    }
    return gt`This provider cannot generate ${{
      operation: messages(OPERATION_LABELS[problem]),
    }} on ${{ environment: first.label }}. Choose another provider for this setting.`;
  };
}
