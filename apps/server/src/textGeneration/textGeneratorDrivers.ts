import { TextGenerationFailureKind } from "@t3tools/contracts/git";
import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts/settings";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { normalizeClaudeTurnTokenUsage } from "../provider/ClaudeTurnTokenUsage.ts";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  {
    detail: Schema.String,
    kind: Schema.optional(TextGenerationFailureKind),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface FeatureDispatch {
  readonly isDispatchCurrent: (() => boolean) | undefined;
}

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    maxOutputTokens?: number,
    feature?: FeatureDispatch,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

/** How long a configured generator may take to answer. A plugin's request cannot wait longer. */
export const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;
const MAX_ERROR_DETAIL_LENGTH = 300;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const trimmed = message?.trim();
  const end =
    (trimmed?.codePointAt(MAX_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
      ? MAX_ERROR_DETAIL_LENGTH - 1
      : MAX_ERROR_DETAIL_LENGTH;
  const detail = trimmed?.slice(0, end);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const endpoint = (connection: TextGeneratorConnection, path: string) => {
  const url = new URL(connection.baseUrl);
  // The settings schema accepts a trailing empty "?" or "#"; drop them so the path lands in the pathname.
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url.toString();
};

const decodeUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    usage: Schema.Struct({
      input_tokens: Schema.optional(Schema.Unknown),
      output_tokens: Schema.optional(Schema.Unknown),
      output_tokens_details: Schema.optional(Schema.Unknown),
      cache_creation_input_tokens: Schema.optional(Schema.Unknown),
      cache_read_input_tokens: Schema.optional(Schema.Unknown),
      prompt_tokens: Schema.optional(Schema.Unknown),
      completion_tokens: Schema.optional(Schema.Unknown),
      prompt_tokens_details: Schema.optional(
        Schema.NullOr(Schema.Struct({ cached_tokens: Schema.optional(Schema.Unknown) })),
      ),
      completion_tokens_details: Schema.optional(
        Schema.NullOr(Schema.Struct({ reasoning_tokens: Schema.optional(Schema.Unknown) })),
      ),
    }),
  }),
);

const reportFeatureUsage = Effect.fn("TextGenerator.reportFeatureUsage")(function* (
  kind: TextGeneratorKind,
  body: unknown,
  completed: boolean,
) {
  const parsed = decodeUsage(body);
  if (Option.isNone(parsed)) return;
  const { usage } = parsed.value;
  const report = yield* TextGenerationOperations.ReportUsage;
  const counts =
    kind === "anthropic"
      ? normalizeClaudeTurnTokenUsage(
          { subtype: completed ? "success" : "error_during_execution", usage },
          false,
          completed ? "completed" : "failed",
        )
      : TextGenerationOperations.featureUsage(
          {
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
            cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
            reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
          },
          completed,
        );
  yield* report(counts).pipe(
    Effect.catch(() => Effect.logWarning("Could not record model API usage.")),
  );
});

// Apply the live check after client middleware, even if a client tries to retry.
const featureFetch = (
  upstream: typeof globalThis.fetch,
  { isDispatchCurrent }: FeatureDispatch,
): typeof globalThis.fetch => {
  let attempted = false;
  return async (url, init) => {
    if (attempted || !init?.body) throw new Error("Expected one feature request.");
    attempted = true;
    const once: RequestInit & { readonly duplex: "half" } = {
      ...init,
      body: TextGenerationOperations.featureRequestBody(init.body, init.signal, isDispatchCurrent),
      duplex: "half",
    };
    return upstream(url, once);
  };
};

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
  feature?: FeatureDispatch & { readonly kind: TextGeneratorKind },
) {
  const http = yield* HttpClient.HttpClient;
  const execute = http.execute(request);
  const send = feature
    ? Effect.provideService(
        execute,
        FetchHttpClient.Fetch,
        featureFetch(yield* FetchHttpClient.Fetch, feature),
      )
    : execute;
  const response: HttpClientResponse.HttpClientResponse = yield* send.pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
          cause,
        }),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  const success = response.status >= 200 && response.status < 300;
  if (feature) yield* reportFeatureUsage(feature.kind, body, success);
  if (!success) {
    const message = decodeApiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message : undefined,
    );
    return yield* new TextGeneratorRequestError({
      detail: describeStatus(label, response.status, message),
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply T3 Code couldn't read.`,
          // A missing or broken transport envelope cannot prove the model returned an answer.
          ...(feature === undefined ? { kind: "invalid-output" as const } : {}),
          cause,
        }),
    ),
  );
});

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} took too long to respond.` }),
          ),
      }),
    );

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | null | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt, maxOutputTokens, feature) => {
    const { label } = connection;
    let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        model,
        messages: [{ role: "user", content: prompt }],
        ...(maxOutputTokens === undefined ? {} : { max_completion_tokens: maxOutputTokens }),
      }),
    );
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(
      label,
      request,
      ChatCompletion,
      feature && { ...feature, kind: "openaiCompatible" },
    ).pipe(
      Effect.flatMap((completion) => {
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              kind: "output-limit",
            }),
          );
        }
        return text
          ? Effect.succeed(text)
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                kind: "empty",
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(label, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt, maxOutputTokens, feature) => {
    const { label } = connection;
    const request = anthropicRequest(
      HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          max_tokens: maxOutputTokens ?? 8192,
          messages: [{ role: "user", content: prompt }],
        }),
      ),
      connection.apiKey,
    );
    return sendJson(
      label,
      request,
      AnthropicMessage,
      feature && { ...feature, kind: "anthropic" },
    ).pipe(
      Effect.flatMap((message) => {
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              kind: "output-limit",
            }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed(text)
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                kind: "empty",
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const { label } = connection;
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          label,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
