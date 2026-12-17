import type { AssistantMessage, Part } from "@opencode-ai/sdk/v2";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProviderDriverKind,
  settingsSecretLiteral,
  TextGenerationError,
} from "@t3tools/contracts";
import { brokenVersionDetail } from "@t3tools/provider-core/server/compatibility";
import type { OpenCodeSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

const GENERATION_TIMEOUT = "3 minutes";
const DENY_ALL = { permission: "*", pattern: "*", action: "deny" } as const;

const OpenCodeTextGenerationOperation = Schema.Literals([
  "generateCommitMessage",
  "generatePrContent",
  "generateBranchName",
  "generateThreadTitle",
  "generateReviewGuide",
  "generateTranscriptionPostProcessing",
  "generateFeature",
]);

const openCodeTextGenerationErrorContext = {
  operation: OpenCodeTextGenerationOperation,
  cwd: Schema.String,
};

export class OpenCodeTextGenerationSessionRequestError extends Schema.TaggedError<OpenCodeTextGenerationSessionRequestError>()(
  "OpenCodeTextGenerationSessionRequestError",
  {
    ...openCodeTextGenerationErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode session creation request failed for ${this.operation} in ${this.cwd}.`;
  }
}

export class OpenCodeTextGenerationSessionPayloadError extends Schema.TaggedError<OpenCodeTextGenerationSessionPayloadError>()(
  "OpenCodeTextGenerationSessionPayloadError",
  openCodeTextGenerationErrorContext,
) {
  override get message(): string {
    return `OpenCode session.create returned no session payload for ${this.operation} in ${this.cwd}.`;
  }
}

const openCodePromptErrorContext = {
  ...openCodeTextGenerationErrorContext,
  sessionId: Schema.String,
  providerId: Schema.String,
  modelId: Schema.String,
};

export class OpenCodeTextGenerationPromptRequestError extends Schema.TaggedError<OpenCodeTextGenerationPromptRequestError>()(
  "OpenCodeTextGenerationPromptRequestError",
  {
    ...openCodePromptErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode prompt request failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}).`;
  }
}

export class OpenCodeTextGenerationPromptResponseError extends Schema.TaggedError<OpenCodeTextGenerationPromptResponseError>()(
  "OpenCodeTextGenerationPromptResponseError",
  {
    ...openCodePromptErrorContext,
    providerErrorName: Schema.optional(Schema.String),
    statusCode: Schema.optional(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const providerError = this.providerErrorName ? ` ${this.providerErrorName}` : "";
    const status = this.statusCode === undefined ? "" : `, HTTP ${this.statusCode}`;
    return `OpenCode prompt${providerError} failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}${status}).`;
  }
}

function openCodePromptResponseErrorDetail(error: OpenCodeTextGenerationPromptResponseError) {
  if (
    error.providerErrorName === "ProviderAuthError" ||
    error.statusCode === 401 ||
    error.statusCode === 403
  ) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (error.statusCode === 429) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (error.providerErrorName === "ContextOverflowError") {
    return "The prompt is too long for the selected model's context window.";
  }
  if (error.providerErrorName === "MessageAbortedError") {
    return "OpenCode stopped the generation.";
  }
  if (error.statusCode !== undefined) {
    return `The model provider failed the request (HTTP ${error.statusCode}).`;
  }
  return "OpenCode could not generate the text.";
}

export class OpenCodeTextGenerationEmptyOutputError extends Schema.TaggedError<OpenCodeTextGenerationEmptyOutputError>()(
  "OpenCodeTextGenerationEmptyOutputError",
  {
    ...openCodePromptErrorContext,
    responsePartCount: NonNegativeInt,
    textPartCount: NonNegativeInt,
  },
) {
  override get message(): string {
    return `OpenCode returned empty output for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}, ${this.responsePartCount} response parts, ${this.textPartCount} text parts).`;
  }
}

interface OpenCodePromptFailure {
  readonly name?: string;
  readonly statusCode?: number;
}

interface OpenCodeTextPart {
  readonly type: "text";
  readonly text: string;
}

function getOpenCodePromptFailure(error: unknown): OpenCodePromptFailure | null {
  if (!error || typeof error !== "object") {
    return null;
  }

  const name =
    "name" in error && typeof error.name === "string" && error.name.trim().length > 0
      ? error.name.trim()
      : undefined;
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : {};
  const statusCode =
    "statusCode" in data && typeof data.statusCode === "number" && Number.isInteger(data.statusCode)
      ? data.statusCode
      : undefined;
  const hasMessage =
    "message" in data && typeof data.message === "string" && data.message.trim().length > 0;
  if (!name && statusCode === undefined && !hasMessage) {
    return null;
  }

  return {
    ...(name ? { name } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function isOpenCodeTextPart(part: unknown): part is OpenCodeTextPart {
  return (
    part !== null &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string"
  );
}

function getOpenCodeTextResponse(parts: ReadonlyArray<unknown> | undefined): string {
  return (parts ?? [])
    .filter(isOpenCodeTextPart)
    .map((part) => part.text)
    .join("")
    .trim();
}

function featureMessageUsage(info: AssistantMessage, parts: ReadonlyArray<Part>) {
  const steps = new Map<string, AssistantMessage["tokens"]>();
  let complete = !info.error && info.finish === "stop";
  for (const part of parts) {
    if (part.type !== "step-finish") continue;
    if (!part.id || part.sessionID !== info.sessionID || part.messageID !== info.id) {
      complete = false;
      continue;
    }
    if (!steps.has(part.id)) steps.set(part.id, part.tokens);
  }
  // The assistant snapshot overlaps the step counters. Never add it to them.
  const samples = steps.size > 0 ? [...steps.values()] : [info.tokens];
  const sum = (field: (tokens: AssistantMessage["tokens"]) => unknown) => {
    let total = 0;
    for (const sample of samples) {
      const count = TextGenerationOperations.tokenCount(field(sample));
      if (count === undefined) return undefined;
      total += count;
    }
    return total;
  };
  const input = sum((t) => t?.input);
  const output = sum((t) => t?.output);
  const cachedInputTokens = sum((t) => t?.cache?.read);
  const cacheCreationTokens = sum((t) => t?.cache?.write);
  const reasoningTokens = sum((t) => t?.reasoning);
  return TextGenerationOperations.featureUsage(
    {
      inputTokens:
        input !== undefined && cachedInputTokens !== undefined && cacheCreationTokens !== undefined
          ? input + cachedInputTokens + cacheCreationTokens
          : undefined,
      outputTokens:
        output !== undefined && reasoningTokens !== undefined
          ? output + reasoningTokens
          : undefined,
      cachedInputTokens,
      cacheCreationTokens,
      reasoningTokens,
    },
    complete,
  );
}

export const makeOpenCodeTextGeneration = Effect.fn("makeOpenCodeTextGeneration")(function* (
  openCodeSettings: OpenCodeSettings,
) {
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const serverOwner = yield* OpenCodeServerOwner.OpenCodeServerOwner;

  const runOpenCodeJson = Effect.fn("runOpenCodeJson")(function* <S extends Schema.Top>(
    input: TextGenerationOperations.Request<S>,
  ) {
    const feature = input.operation === "generateFeature";
    const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(input.modelSelection.model);
    if (!parsedModel) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: "OpenCode model selection must use the 'provider/model' format.",
      });
    }

    const fileParts = yield* OpenCodeRuntime.toOpenCodeFileParts({
      attachments: feature
        ? undefined
        : input.attachments?.filter((attachment) => attachment.type === "image"),
      resolveAttachmentPath: host.resolveAttachmentPath,
      fileSystem,
    });

    const runAgainstServer = Effect.fn("runOpenCodeJson.runAgainstServer")(
      function* (
        server: Pick<
          OpenCodeRuntime.OpenCodeServerConnection,
          "url" | "serverPassword" | "version"
        >,
      ) {
        // Text generation does not open a session, so the shared session check never sees it.
        const broken = brokenVersionDetail({
          name: "OpenCode",
          version: server.version,
          advisory: yield* host.compatibility(ProviderDriverKind.make("opencode"), server.version),
        });
        if (broken !== undefined) {
          return yield* new TextGenerationError({ operation: input.operation, detail: broken });
        }
        const client = yield* openCodeRuntime.createOpenCodeSdkClient({
          baseUrl: server.url,
          directory: input.cwd,
          ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
        });
        const session = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.create(
              {
                title: `T3 Code ${input.operation}`,
                // Zen free models require a tool. Only ordinary generation may allow read.
                permission: feature
                  ? [DENY_ALL]
                  : [DENY_ALL, { permission: "read", pattern: "*", action: "allow" }],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationSessionRequestError({
              operation: input.operation,
              cwd: input.cwd,
              cause,
            }),
        });
        if (!session.data) {
          return yield* new OpenCodeTextGenerationSessionPayloadError({
            operation: input.operation,
            cwd: input.cwd,
          });
        }
        yield* Effect.addFinalizer(() =>
          OpenCodeRuntime.runOpenCodeSdk("session.delete", (signal) =>
            client.session.delete({ sessionID: session.data.id }, { signal }),
          ).pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: "Warn" })),
        );
        if (feature) {
          const { directory, permission, parentID } = session.data;
          if (
            directory !== input.cwd ||
            parentID !== undefined ||
            !Equal.equals(permission, [DENY_ALL])
          ) {
            return yield* new TextGenerationError({
              operation: input.operation,
              detail: "OpenCode did not confirm an isolated session with all tools denied.",
            });
          }
        }
        const selectedAgent = feature
          ? undefined
          : getModelSelectionStringOptionValue(input.modelSelection, "agent");
        const variant = OpenCodeRuntime.openCodeVariant(input.modelSelection);
        const selectedVariant = feature
          ? variant
          : yield* OpenCodeRuntime.resolveOpenCodeVariant(client, parsedModel, variant);
        const promptContext = {
          operation: input.operation,
          cwd: input.cwd,
          sessionId: session.data.id,
          providerId: parsedModel.providerID,
          modelId: parsedModel.modelID,
        };

        const result = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.prompt(
              {
                sessionID: session.data.id,
                model: parsedModel,
                ...(selectedAgent ? { agent: selectedAgent } : {}),
                ...(selectedVariant ? { variant: selectedVariant } : {}),
                parts: [{ type: "text", text: input.prompt }, ...fileParts],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationPromptRequestError({
              ...promptContext,
              cause,
            }),
        }).pipe(
          // Disconnecting the HTTP request does not stop work in a shared or external server.
          Effect.onError((cause) =>
            !feature && !Cause.hasInterrupts(cause)
              ? Effect.void
              : OpenCodeRuntime.runOpenCodeSdk("session.abort", (signal) =>
                  client.session.abort({ sessionID: session.data.id }, { signal }),
                ).pipe(
                  Effect.interruptible,
                  Effect.timeout("10 seconds"),
                  Effect.catch(() =>
                    Effect.logWarning(
                      "Failed to stop cancelled OpenCode text generation.",
                      promptContext,
                    ),
                  ),
                  Effect.asVoid,
                ),
          ),
        );
        const info = result.data?.info;
        if (feature) {
          if (
            !info ||
            info.sessionID !== session.data.id ||
            info.role !== "assistant" ||
            !info.id ||
            info.providerID !== parsedModel.providerID ||
            info.modelID !== parsedModel.modelID ||
            (variant !== undefined && info.variant !== variant)
          ) {
            return yield* new TextGenerationError({
              operation: input.operation,
              detail: "OpenCode did not confirm the selected model and session.",
            });
          }
          const report = yield* TextGenerationOperations.ReportUsage;
          yield* report(featureMessageUsage(info, result.data?.parts ?? []));
        }
        const promptError = info?.error;
        const promptFailure = getOpenCodePromptFailure(promptError);
        if (promptFailure) {
          return yield* new OpenCodeTextGenerationPromptResponseError({
            ...promptContext,
            ...(promptFailure.name ? { providerErrorName: promptFailure.name } : {}),
            ...(promptFailure.statusCode !== undefined
              ? { statusCode: promptFailure.statusCode }
              : {}),
            cause: promptError,
          });
        }
        const responseParts = result.data?.parts ?? [];
        const rawText = getOpenCodeTextResponse(responseParts);
        if (rawText.length === 0) {
          return yield* new OpenCodeTextGenerationEmptyOutputError({
            ...promptContext,
            responsePartCount: responseParts.length,
            textPartCount: responseParts.filter(isOpenCodeTextPart).length,
          });
        }
        return rawText;
      },
      Effect.scoped,
      Effect.catchTags({
        OpenCodeTextGenerationSessionRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationSessionPayloadError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create returned no session payload.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.prompt request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptResponseError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: openCodePromptResponseErrorDetail(cause),
              cause,
            }),
          ),
        OpenCodeTextGenerationEmptyOutputError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode returned empty output.",
              cause,
            }),
          ),
      }),
    );

    const serverOutput =
      openCodeSettings.serverUrl.length > 0
        ? openCodeRuntime
            .connectToOpenCodeServer({
              binaryPath: openCodeSettings.binaryPath,
              directory: input.cwd,
              serverUrl: openCodeSettings.serverUrl,
              ...(settingsSecretLiteral(openCodeSettings.serverPassword)
                ? { serverPassword: settingsSecretLiteral(openCodeSettings.serverPassword) }
                : {}),
            })
            .pipe(Effect.flatMap(runAgainstServer), Effect.scoped)
        : serverOwner.withServer(runAgainstServer);
    const rawOutput = yield* serverOutput.pipe(
      Effect.timeoutOrElse({
        duration: GENERATION_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "OpenCode did not finish generating in time.",
            }),
          ),
      }),
      Effect.catchTags({
        OpenCodeRuntimeError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
              cause,
            }),
          ),
      }),
    );

    return yield* TextGenerationOperations.decodeJsonReply(input, "OpenCode", rawOutput);
  });

  return {
    ...TextGenerationOperations.fromRunner(
      "OpenCodeTextGeneration",
      TextGenerationOperations.withoutInvestigation("OpenCode", runOpenCodeJson),
    ),
    generateFeature: TextGenerationOperations.featureFromRunner(runOpenCodeJson),
  };
});
