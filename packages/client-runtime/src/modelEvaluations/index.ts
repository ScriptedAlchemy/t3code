import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ModelEvaluationGuidance,
  ModelEvaluationListInput,
  ModelEvaluationClearInput,
  ModelEvaluationRecord,
  ModelEvaluationReport,
  ModelEvaluationVerdict,
} from "@t3tools/contracts/modelEvaluation";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import {
  resolveReportedProviderEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  getInitialServerConfig,
  request,
  requestGuarded,
  EnvironmentRpcUnavailableError,
} from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export const MODEL_EVALUATIONS_PLUGIN_ID = "t3/model-evaluations";

type EvaluationConfig = Pick<ServerConfig, "environment" | "settings"> | null | undefined;

/** The user opted in, but the plugin that scores tasks now is not running. */
export const modelEvaluationsNeedPlugin = (config: EvaluationConfig): boolean =>
  config?.settings.enableModelEvaluations === true &&
  config.environment.capabilities.modelEvaluations === false;

/**
 * Environments opted out here while the plugin was not running. They look like ones that never
 * opted in, so this keeps their saved scores on screen until the app restarts.
 */
export const modelEvaluationOptOutsAtom = Atom.keepAlive(
  Atom.make<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>()),
);

export const modelEvaluationsShown = (
  environmentId: EnvironmentId,
  config: EvaluationConfig,
  optOuts: ReadonlySet<EnvironmentId>,
): boolean =>
  config?.environment.capabilities.modelEvaluations === true ||
  modelEvaluationsNeedPlugin(config) ||
  optOuts.has(environmentId);

const pluginNotice = msg(
  "Scoring is unavailable. When a scoring plugin starts, each score will use an extra model call. Turn off evaluations to prevent this. Your saved scores are kept.",
);

const pausedPluginNotice = msg(
  "Scoring is unavailable and plugin model use is paused. If you resume model use with a scoring plugin running, each score will use an extra model call. Turn off evaluations to prevent this. Your saved scores are kept.",
);

export const modelEvaluationsOptedOutNotice = msg(
  "Evaluations are off. You can turn them back on when a scoring plugin is running.",
);

/** What to tell a user whose shown environment is not running the plugin. */
export const modelEvaluationsInactiveNotice = (config: EvaluationConfig) =>
  !modelEvaluationsNeedPlugin(config)
    ? modelEvaluationsOptedOutNotice
    : config?.settings.pausePluginGeneration
      ? pausedPluginNotice
      : pluginNotice;

const requireCapability = Effect.fn("ModelEvaluations.requireCapability")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const config = yield* getInitialServerConfig().pipe(
    Effect.mapError((error) =>
      error._tag === "EnvironmentRpcUnavailableError"
        ? error
        : new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            message: `Could not read model evaluation settings on ${supervisor.target.label}: ${error.detail}`,
          }),
    ),
  );
  if (config.environment.capabilities.modelEvaluations === undefined) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      message: "Update this server to use model evaluations.",
    });
  }
});

export function createModelEvaluationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "model-evaluations:list",
    tag: WS_METHODS.modelEvaluationsList,
    staleTimeMs: 0,
    execute: Effect.fn("ModelEvaluations.list")(function* (
      input: typeof ModelEvaluationListInput.Type,
    ) {
      yield* requireCapability();
      return yield* request(WS_METHODS.modelEvaluationsList, input);
    }),
  });
  return {
    list,
    clear: createEnvironmentRpcCommand(runtime, {
      label: "model-evaluations:clear",
      tag: WS_METHODS.modelEvaluationsClear,
      execute: Effect.fn("ModelEvaluations.clear")(function* (
        input: typeof ModelEvaluationClearInput.Type,
      ) {
        yield* requireCapability();
        return yield* requestGuarded(WS_METHODS.modelEvaluationsClear, input);
      }),
      onSuccess: (target, registry) => Effect.sync(() => registry.refresh(list(target))),
    }),
  };
}

/** Whether the judge that scoring would use can run, so that turning scoring on does something. */
export function modelEvaluationJudgeReady({
  settings,
  providers,
}: Pick<ServerConfig, "settings" | "providers">): boolean {
  const judge = settings.modelEvaluationModelSelection ?? settings.textGenerationModelSelection;
  const api = textGeneratorForSelection(settings, judge.instanceId);
  if (api !== undefined) return api.enabled;
  return providers.some(
    (provider) =>
      provider.instanceId === judge.instanceId &&
      isModelEvaluationJudge(provider) &&
      // Settings change before the server reports the provider again.
      resolveReportedProviderEnabled(settings, null, provider) &&
      provider.installed &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      provider.availability !== "unavailable" &&
      provider.models.some(
        (model) => model.slug === judge.model && model.supportsTextGeneration !== false,
      ),
  );
}

export function isModelEvaluationJudge(provider: ServerProvider): boolean {
  return (
    provider.supportsTextGeneration !== false &&
    provider.textGenerationOperations?.includes("generateModelEvaluation") === true
  );
}

export function modelEvaluationJudgeModels({
  providers,
  settings,
}: Pick<ServerConfig, "providers" | "settings">) {
  const available = new Map<ServerProvider["instanceId"], Set<string>>();
  for (const provider of providers) {
    if (
      !isModelEvaluationJudge(provider) ||
      provider.status === "error" ||
      provider.availability === "unavailable" ||
      textGeneratorForSelection(settings, provider.instanceId) !== undefined
    )
      continue;
    available.set(
      provider.instanceId,
      new Set(
        provider.models
          .filter((model) => model.supportsTextGeneration !== false)
          .map((model) => model.slug),
      ),
    );
  }
  return ({ instanceId, model }: ModelSelection) => available.get(instanceId)?.has(model) === true;
}

export function modelEvaluationSelectionLabel(selection: ModelSelection): string {
  const options = selection.options?.map((option) => `${option.id}: ${option.value}`).join(", ");
  return `${selection.model} (${selection.instanceId})${options ? ` · ${options}` : ""}`;
}

const SCORE_LABELS = {
  taskCompletion: msg({
    context: "model evaluation score dimension",
  })`Task completion`,
  correctness: msg({
    context: "model evaluation score dimension",
  })`Correctness`,
  instructionFollowing: msg({
    context: "model evaluation score dimension",
  })`Instruction following`,
  verification: msg({
    context: "model evaluation score dimension",
  })`Verification`,
} as const;

export function modelEvaluationScoreRows(guidance: ModelEvaluationGuidance, resolve: M = mSource) {
  return Object.entries(SCORE_LABELS).map(([key, label]) => {
    const dimension = key as keyof typeof SCORE_LABELS;
    const score = guidance.meanScores[dimension];
    return {
      key,
      label: resolve(label),
      value:
        score === null
          ? resolve(
              msg({
                context: "model evaluation score without evidence",
              })`Not established`,
            )
          : `${score.toFixed(1)} / 4`,
      count: guidance.scoreCounts[dimension],
    };
  });
}

/** One saved evaluation's scores, for when the plugin that averages them is not running. */
export function modelEvaluationScoreSummary(
  scores: ModelEvaluationVerdict["scores"],
  resolve: M = mSource,
): string {
  return Object.entries(SCORE_LABELS)
    .flatMap(([key, label]) => {
      const score = scores[key as keyof typeof SCORE_LABELS];
      return score === null ? [] : [`${resolve(label)}: ${score} / 4`];
    })
    .join(" · ");
}

export function modelEvaluationGuidanceKey(guidance: ModelEvaluationGuidance): string {
  return JSON.stringify([
    guidance.modelSelection,
    guidance.evaluatorSelection,
    guidance.rubricVersion,
    guidance.taskCategory,
    guidance.scope,
  ]);
}

/** What to ask before deleting a project's scores and guidance. */
export const modelEvaluationClearConfirmation = (project: string) => ({
  title: msg`Clear evaluations for ${{ project }}?`,
  message: msg("This deletes this project's saved scores and learned guidance."),
  confirm: msg("Clear history"),
  destructive: true as const,
});

/** Clearing needs the grant and something saved, and waits for the report in flight. */
export const modelEvaluationsCanClear = (input: {
  readonly allowed: boolean;
  readonly busy: boolean;
  readonly report: ModelEvaluationReport | null;
}) => input.allowed && !input.busy && (input.report?.records.length ?? 0) > 0;

/** The notes above a project's report, as every client words them. */
export function modelEvaluationReportNotes(
  report: ModelEvaluationReport,
  input: { readonly enabled: boolean; readonly active: boolean },
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    resolve(
      msg`Up to ${{ limit: report.windowLimit }} evaluations from the past 90 days. Scores use 0–4; unknown dimensions stay unscored. Small samples and judge opinions are advisory.`,
    ),
    ...(input.enabled
      ? []
      : [resolve(msg("Evaluations are off; saved history is still available."))]),
    ...(report.records.length > 0
      ? []
      : [
          input.active
            ? resolve(
                msg(
                  "No evaluations yet. Complete a task with evaluations enabled to collect scores.",
                ),
              )
            : resolve(msg("No saved evaluations for this project.")),
        ]),
  ];
}

/** One model's guidance as lines: what it is, then what was observed. */
export function modelEvaluationGuidanceText(
  guidance: ModelEvaluationGuidance,
  resolve: M = mSource,
) {
  const count = (value: number) => value.toLocaleString();
  return {
    title: `${modelEvaluationSelectionLabel(guidance.modelSelection)} · ${guidance.taskCategory} · ${guidance.scope}`,
    summary: resolve(
      msg`${{ count: guidance.sampleCount }} scored · ${{ confidence: guidance.confidence }}`,
    ),
    details: [
      resolve(
        msg`Judge: ${{ judge: modelEvaluationSelectionLabel(guidance.evaluatorSelection) }} · ${{ rubric: guidance.rubricVersion }}`,
      ),
      ...modelEvaluationScoreRows(guidance, resolve).map((score) =>
        resolve(
          msg`${{ label: score.label }}: ${{ value: score.value }} (${{ count: score.count }} scored)`,
        ),
      ),
      resolve(
        msg`${{ count: guidance.insufficientEvidenceCount }} observations lacked sufficient evidence.`,
      ),
      ...(guidance.sampleCount > 0
        ? [
            resolve(
              msg`Observed prompt lengths: ${{ min: count(guidance.promptChars.min) }}–${{ max: count(guidance.promptChars.max) }} characters (median ${{ median: count(Math.round(guidance.promptChars.median)) }}); this is not a context-window limit.`,
            ),
          ]
        : []),
    ],
    observations: [
      { title: resolve(msg("Observed strengths")), items: guidance.strengths },
      { title: resolve(msg("Observed limitations")), items: guidance.weaknesses },
      { title: resolve(msg("Prompting guidance")), items: guidance.promptAdvice },
    ].filter(({ items }) => items.length > 0),
  };
}

/** One saved evaluation as lines. `formatTime` writes `at` the way the client shows times. */
export function modelEvaluationRecordText(
  record: ModelEvaluationRecord,
  formatTime: (at: string) => string,
  resolve: M = mSource,
) {
  return {
    title: modelEvaluationSelectionLabel(record.modelSelection),
    lines: [
      `${record.scope} · ${record.status.replaceAll("_", " ")} · ${formatTime(record.at)}`,
      resolve(
        msg`Judge: ${{ judge: modelEvaluationSelectionLabel(record.evaluatorSelection) }} · ${{ rubric: record.rubricVersion }}`,
      ),
      ...(record.verdict && record.status === "scored"
        ? [modelEvaluationScoreSummary(record.verdict.scores, resolve)]
        : []),
      ...(record.verdict ? [record.verdict.rationale.text] : []),
      ...(record.reason ? [record.reason] : []),
    ],
  };
}
