import { AI } from "@opencode/ai";
import { openaiCompatible } from "@opencode/ai/providers/openai-compatible";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { FeatureGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { FeatureRoute } from "./featureRoute.ts";

const GENERATION_TIMEOUT = "3 minutes";

const RequestBody = Schema.fromJsonString(
  Schema.Struct({ model: Schema.String, tools: Schema.optional(Schema.Never) }),
);
const decodeRequestBody = Schema.decodeUnknownOption(RequestBody);
const isNamedFrame = Schema.is(Schema.Struct({ model: Schema.NonEmptyString }));
const isHttpFailure = Schema.is(
  Schema.Struct({ reason: Schema.Struct({ http: Schema.Struct({ status: Schema.Int }) }) }),
);

const failure = (detail: string, kind?: TextGenerationError["kind"]) =>
  new TextGenerationError({
    operation: "generateFeature",
    detail,
    ...(kind === undefined ? {} : { kind }),
  });

// Node can resend a byte body after HTTP 421. A stream cannot be replayed.
const makeSingleSendFetch = (
  url: string,
  model: string,
  isDispatchCurrent: FeatureGenerationInput["isDispatchCurrent"],
): typeof globalThis.fetch => {
  let sent = false;
  return async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const body = Option.getOrUndefined(decodeRequestBody(text));
    if (sent || request.url !== url || request.method !== "POST" || body?.model !== model)
      throw new Error("Refused a request that differs from the approved one.");
    sent = true;
    const headers = new Headers(request.headers);
    for (const name of ["traceparent", "tracestate", "b3"]) headers.delete(name);
    const once: RequestInit & { readonly duplex: "half" } = {
      method: "POST",
      headers,
      body: new Response(text).body,
      duplex: "half",
      redirect: "error",
      signal: request.signal,
    };
    if (request.signal.aborted || isDispatchCurrent?.() === false)
      throw new Error("The feature request is no longer current.");
    // oxlint-disable-next-line effecttsgo/global-fetch -- the SDK takes a fetch, and this is the one it sends with
    return globalThis.fetch(url, once);
  };
};

export const generateFeature = Effect.fn("OpenCode2FeatureGeneration.generateFeature")(function* (
  route: FeatureRoute | undefined,
  input: FeatureGenerationInput,
) {
  if (!route || !input.route || Redacted.value(route.identity) !== Redacted.value(input.route))
    return yield* failure("The OpenCode model's route changed. Choose the model again.");

  const url = new URL(`${route.baseURL.replace(/\/+$/, "")}/chat/completions`).href;
  const model = openaiCompatible({
    provider: route.providerID,
    baseURL: route.baseURL,
    apiKey: Redacted.value(route.apiKey),
  }).model(route.wireModel);
  const request = {
    model:
      route.reasoningField === undefined
        ? model
        : {
            ...model,
            compatibility: { ...model.compatibility, reasoningField: route.reasoningField },
          },
    prompt: input.prompt,
    includeRaw: true,
  };
  const send = async (signal: AbortSignal) => {
    const ai = AI.make({
      fetch: makeSingleSendFetch(url, route.wireModel, input.isDispatchCurrent),
    });
    try {
      const models = new Set<string>();
      let usedTool = false;
      let finish;
      for await (const event of ai.stream(request, { signal })) {
        if (event.type === "raw" && isNamedFrame(event.data)) models.add(event.data.model);
        if (event.type.startsWith("tool-")) usedTool = true;
        if (event.type === "finish") finish = event;
      }
      return { models, usedTool, finish };
    } finally {
      await ai.dispose();
    }
  };

  yield* input.beforeDispatch;
  const { models, usedTool, finish } = yield* Effect.tryPromise({
    try: send,
    // The SDK's error can quote the prompt or the reply, so only its status leaves here.
    catch: (cause) =>
      failure(
        isHttpFailure(cause)
          ? `The model provider failed the request (HTTP ${cause.reason.http.status}).`
          : "The model provider did not complete the request.",
      ),
  }).pipe(
    Effect.timeoutOrElse({
      duration: GENERATION_TIMEOUT,
      orElse: () => Effect.fail(failure("The model provider did not finish in time.")),
    }),
  );

  // A rejected reply was still paid for.
  if (finish?.usage) {
    const report = yield* TextGenerationOperations.ReportUsage;
    yield* report(
      TextGenerationOperations.featureUsage(
        {
          inputTokens: finish.usage.inputTokens,
          outputTokens: finish.usage.outputTokens,
          cachedInputTokens: finish.usage.cacheReadInputTokens,
          cacheCreationTokens: finish.usage.cacheWriteInputTokens,
          reasoningTokens: finish.usage.reasoningTokens,
        },
        true,
      ),
    );
  }
  if (models.size !== 1 || !models.has(route.wireModel))
    return yield* failure("The model provider did not confirm the selected model.");
  if (finish?.reason === "length")
    return yield* failure("The model reached its output limit.", "output-limit");
  if (usedTool || finish?.reason !== "stop")
    return yield* failure("The model did not finish with a plain answer.");
  const text = (finish.message?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  if (!text.trim()) return yield* failure("The model returned empty output.", "empty");
  return yield* TextGenerationOperations.decodeJsonReply(
    { operation: "generateFeature", outputSchema: input.outputSchema },
    "OpenCode",
    text,
  );
});
