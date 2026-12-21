import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  type ChatAttachment,
  type ModelSelection,
  TextGenerationError,
  type TextGenerationOperation,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";

import {
  supportedTextGenerationOperations,
  type TextGenerationSupport,
} from "./textGenerationSupport.ts";
import type { ProviderTextGeneration, ProviderTextGenerationRuntime } from "./textGeneration.ts";
import { buildModelEvaluationPrompt, validateModelEvaluationVerdict } from "./modelEvaluation.ts";
import {
  buildProjectMemoryCurationPrompt,
  validateProjectMemoryCuration,
} from "./textGenerationCuration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildConversationSummaryPrompt,
  buildFactStandingCheckPrompt,
  buildKnowledgeCandidatesPrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

export type Operation = TextGenerationOperation | "generateFeature";

/** Each report replaces this invocation's usage snapshot, including on cancellation. */
export const ReportUsage = Context.Reference<
  (usage: TurnTokenUsage) => Effect.Effect<void, TextGenerationError>
>("@t3tools/provider-core/textGenerationOperations/ReportUsage", {
  defaultValue: () => () => Effect.void,
});

const tokenCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Some CLIs emit an all-zero placeholder when the backend omits usage.
export function featureUsage(
  counts: {
    readonly inputTokens?: unknown;
    readonly outputTokens?: unknown;
    readonly cachedInputTokens?: unknown;
    readonly cacheCreationTokens?: unknown;
    readonly reasoningTokens?: unknown;
  },
  completed: boolean,
): TurnTokenUsage {
  const scope = { usageScope: "main_agent", hasSubagents: false } as const;
  const inputTokens = tokenCount(counts.inputTokens);
  const outputTokens = tokenCount(counts.outputTokens);
  const cachedInputTokens = tokenCount(counts.cachedInputTokens);
  const cacheCreationTokens = tokenCount(counts.cacheCreationTokens);
  const reasoningTokens = tokenCount(counts.reasoningTokens);
  const validCache =
    inputTokens === undefined ||
    (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0) <= inputTokens;
  const validReasoning = outputTokens === undefined || (reasoningTokens ?? 0) <= outputTokens;
  const fields = {
    ...scope,
    ...(validCache && cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(validCache && cacheCreationTokens !== undefined && { cacheCreationTokens }),
    ...(validReasoning && reasoningTokens !== undefined && { reasoningTokens }),
  };
  if (
    !inputTokens &&
    !outputTokens &&
    !fields.cachedInputTokens &&
    !fields.cacheCreationTokens &&
    !fields.reasoningTokens
  )
    return { ...scope, usageStatus: "unavailable" };
  if (
    completed &&
    inputTokens !== undefined &&
    outputTokens !== undefined &&
    validCache &&
    validReasoning &&
    Object.values(counts).every((value) => value === undefined || tokenCount(value) !== undefined)
  ) {
    return { ...fields, usageStatus: "complete", inputTokens, outputTokens };
  }
  return { ...fields, usageStatus: "partial", inputTokens, outputTokens };
}

// Only runners with a dedicated feature dispatch path opt in to generateFeature.
export interface Request<S extends Schema.Top, Op extends Operation = TextGenerationOperation> {
  readonly operation: Op;
  readonly cwd: string;
  readonly prompt: string;
  readonly maxOutputTokens?: number;
  readonly beforeDispatch?: Effect.Effect<void, TextGenerationError>;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner<Op extends Operation = TextGenerationOperation> = <S extends Schema.Top>(
  request: Request<S, Op>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

const decodeJson = Schema.decodeExit(Schema.fromJsonString(Schema.Unknown));
const isJson = (text: string) => Exit.isSuccess(decodeJson(text));

const balancedValueEnd = (text: string, start: number) => {
  const closers: Array<string> = [];
  let inString = false;
  let escaping = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaping) escaping = false;
      else if (char === "\\") escaping = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") closers.push("}");
    else if (char === "[") closers.push("]");
    else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return -1;
      if (closers.length === 0) return index;
    }
  }
  return -1;
};

// Top-level JSON objects and arrays in reply order. A value that parses hides the values inside
// it, so an array reply never decodes as its first element.
const topLevelJsonValues = (text: string) => {
  const values: Array<string> = [];
  for (let start = text.search(/[[{]/); start >= 0;) {
    const end = balancedValueEnd(text, start);
    const value = end < 0 ? undefined : text.slice(start, end + 1);
    let from = start + 1;
    if (value !== undefined && isJson(value)) {
      values.push(value);
      from = end + 1;
    }
    const offset = text.slice(from).search(/[[{]/);
    start = offset < 0 ? -1 : from + offset;
  }
  return values;
};

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S, Operation>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(
    Schema.fromJsonString(request.outputSchema),
    request.operation === "generateModelEvaluation" || request.operation === "curateProjectMemory"
      ? { onExcessProperty: "error" }
      : undefined,
  );
  const trimmed = text.trim();
  const values = isJson(trimmed) ? [] : topLevelJsonValues(trimmed);
  return (
    values.length === 0
      ? decodeOutput(trimmed)
      : Effect.firstSuccessOf(values.map((value) => decodeOutput(value)))
  ).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          kind: "invalid-output",
          cause,
        }),
    ),
  );
};

const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export function fromRunner(
  name: string,
  runner: Runner,
  options: TextGenerationSupport & {
    readonly enforcesOutputSchema?: boolean;
    readonly timesResponse?: boolean;
  } = { supportsInvestigation: false },
): ProviderTextGenerationRuntime {
  const run: Runner = options.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateModelEvaluation: ProviderTextGeneration["generateModelEvaluation"] = Effect.fn(
    `${name}.generateModelEvaluation`,
  )(function* (input) {
    if (options.supportsBlindEvaluation !== true) {
      return yield* new TextGenerationError({
        operation: "generateModelEvaluation",
        detail:
          "This provider cannot isolate a blind evaluator from tools and workspace instructions. Choose a supported evaluator.",
      });
    }
    const verdict = yield* run({
      operation: "generateModelEvaluation",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildModelEvaluationPrompt(input.packet),
    });
    if (!validateModelEvaluationVerdict(verdict, input.packet)) {
      return yield* new TextGenerationError({
        operation: "generateModelEvaluation",
        detail: "The evaluator returned unsupported citations or an inconsistent verdict.",
      });
    }
    return verdict;
  });
  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    if (!options.supportsInvestigation) {
      return yield* investigationUnsupported("generateReviewGuide", name);
    }
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  const generateKnowledgeCandidates: ProviderTextGeneration["generateKnowledgeCandidates"] =
    Effect.fn(`${name}.generateKnowledgeCandidates`)(function* (input) {
      return yield* run({
        operation: "generateKnowledgeCandidates",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildKnowledgeCandidatesPrompt(input),
      });
    });

  // Fails closed: an omitted, repeated or out-of-range ref, or a standing statement that does not
  // name what it refers to, is stored as set aside. A reply off the schema fails the call instead.
  const checkFactStanding: ProviderTextGeneration["checkFactStanding"] = Effect.fn(
    `${name}.checkFactStanding`,
  )(function* (input) {
    if (input.statements.length === 0) return { verdicts: [] };
    const { results } = yield* run({
      operation: "checkFactStanding",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildFactStandingCheckPrompt(input.statements),
    });
    const answers = new Map<number, (typeof results)[number] | null>();
    for (const result of results) answers.set(result.ref, answers.has(result.ref) ? null : result);
    return {
      verdicts: input.statements.map((_, index) => {
        const answer = answers.get(index + 1);
        if (!answer) return "task" as const;
        return answer.verdict === "standing" && !answer.selfContained ? "task" : answer.verdict;
      }),
    };
  });

  const generateConversationSummary: ProviderTextGeneration["generateConversationSummary"] =
    Effect.fn(`${name}.generateConversationSummary`)(function* (input) {
      if (options.supportsConversationSummary === false) {
        return yield* new TextGenerationError({
          operation: "generateConversationSummary",
          detail:
            "This provider cannot isolate a conversation summary from workspace and user instructions. Choose another summary model.",
        });
      }
      return yield* run({
        operation: "generateConversationSummary",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildConversationSummaryPrompt(input),
      });
    });

  const curateProjectMemory: ProviderTextGeneration["curateProjectMemory"] = Effect.fn(
    `${name}.curateProjectMemory`,
  )(function* (input) {
    if (options.supportsBlindEvaluation !== true) {
      return yield* new TextGenerationError({
        operation: "curateProjectMemory",
        detail:
          "This provider cannot isolate memory curation from tools and workspace instructions.",
      });
    }
    if (!validateProjectMemoryCuration([], input.facts)) {
      return yield* new TextGenerationError({
        operation: "curateProjectMemory",
        detail: "The memory review exceeds its budget or contains duplicate fact ids.",
      });
    }
    if (input.facts.length === 0) return { decisions: [] };
    const result = yield* run({
      operation: "curateProjectMemory",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildProjectMemoryCurationPrompt(input.facts),
    });
    if (!validateProjectMemoryCuration(result.decisions, input.facts)) {
      return yield* new TextGenerationError({
        operation: "curateProjectMemory",
        detail:
          "The curator returned unsupported facts, revisions, or unsafe retirement decisions.",
        kind: "invalid-output",
      });
    }
    return result;
  });

  return {
    supportedOperations: supportedTextGenerationOperations(options),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateKnowledgeCandidates,
    generateConversationSummary,
    generateModelEvaluation,
    generateTranscriptionPostProcessing,
    checkFactStanding,
    curateProjectMemory,
  } satisfies ProviderTextGenerationRuntime;
}
