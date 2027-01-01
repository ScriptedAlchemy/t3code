import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type {
  BlindModelEvaluationPacket,
  ModelEvaluationVerdict,
} from "@t3tools/contracts/modelEvaluation";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { ServerProviderAuth, TextGenerationOperation } from "@t3tools/contracts/server";
import type { BranchNamingOptions } from "@t3tools/contracts/settings";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** Limits the model's answer, and separately any wait for a provider update. Startup is not counted. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  /** Titles of the existing threads the message names by chip, link, or id. */
  referencedThreadTitles?: ReadonlyArray<string> | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
  /** The model would not title the thread, so `title` is not one. */
  declined?: boolean | undefined;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

export interface ProviderTextGeneration {
  readonly generateModelEvaluation: (input: {
    readonly cwd: string;
    readonly modelSelection: ModelSelection;
    readonly beforeDispatch?: Effect.Effect<void, TextGenerationError>;
    readonly rubric: string;
    readonly packet: BlindModelEvaluationPacket;
  }) => Effect.Effect<ModelEvaluationVerdict, TextGenerationError>;

  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;
}

export interface FeatureGenerationInput {
  /** An empty directory the host owns for this one invocation. */
  readonly cwd: string;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly outputSchema: Schema.Codec<unknown, unknown>;
  /** The `featureGenerationRoutes` entry the user consented to; send to no other route. */
  readonly route?: Redacted.Redacted<string>;
  readonly beforeDispatch: Effect.Effect<void, TextGenerationError>;
  /** Recheck on the same stack as the transport handoff, after all asynchronous setup. */
  readonly isDispatchCurrent?: () => boolean;
}

/** A provider declares the operations it implements; the application facade validates each call. */
export interface ProviderTextGenerationRuntime extends ProviderTextGeneration {
  readonly supportedOperations: ReadonlyArray<TextGenerationOperation>;
  /** Filter the choices shown for consent and recheck the same restriction before dispatch. */
  readonly supportsFeatureGeneration?: (model: string, auth: ServerProviderAuth) => boolean;
  /** Effective route and credential material, only when the driver can pin both at dispatch.
   * The host signs this server-only value before including it in a consent revision. */
  readonly featureGenerationRoute?: Redacted.Redacted<string>;
  /** The same material per model slug, for routes that can change while the instance lives. The
   * host reads it for each listing and dispatch check, and offers no model it leaves out. */
  readonly featureGenerationRoutes?: Effect.Effect<
    ReadonlyMap<string, Redacted.Redacted<string>>,
    TextGenerationError
  >;
  /** Opt in only when one fresh, noninteractive, tool-less invocation runs the exact selected
   * model on this instance's own login, without model fallback or transport retries. Feature
   * providers call it directly; the application text generation facade never routes to it. */
  readonly generateFeature?: (
    input: FeatureGenerationInput,
  ) => Effect.Effect<unknown, TextGenerationError>;
}
