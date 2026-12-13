import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import type { TurnTokenUsage } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { NotificationHandler } from "@muse-code/sdk";
import { ProviderInstanceId, type ServerProviderModel } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import type { MuseSdkHost } from "./sdk.ts";
import { museModelCapabilities } from "./modelCatalog.ts";
import { makeMuseTextGeneration } from "./textGeneration.ts";

const settings = Schema.decodeSync(MuseSettings)({ enabled: true });
const modelSelection = createModelSelection(
  ProviderInstanceId.make("muse"),
  "muse-spark-1.3-contributor",
  [{ id: "reasoningEffort", value: "high" }],
);
const titleInput = {
  cwd: "/project/should-not-be-used",
  message: "Fix the login form",
  modelSelection,
};

function fixture(
  onTurn?: (emit: (method: string, params: Record<string, unknown>) => void) => void,
  acknowledgeTurn = true,
  modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>,
) {
  let handler: NotificationHandler = () => {};
  let commandSequence = 0;
  let activeTurnId: string | undefined;
  const mintCommandId = () => `turn-${++commandSequence}`;
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const emit = (method: string, params: Record<string, unknown>) =>
    handler({
      jsonrpc: "2.0",
      method,
      params: {
        sessionId: "session-1",
        turnId: activeTurnId,
        ...params,
        ...(params.item
          ? {
              item: {
                revision: 1,
                turnId: activeTurnId,
                ...(params.item as Record<string, unknown>),
              },
            }
          : {}),
      },
    });
  const host: MuseSdkHost = {
    initializeResult: { grantedCapabilities: [] },
    connection: {
      command: vi.fn(async (method, _params, options) => {
        // Connection.command overwrites params.commandId unless supplied in options.
        const commandId = options?.commandId ?? mintCommandId();
        if (method === "session/start") return { session: { sessionId: "session-1" } };
        if (method === "turn/start") {
          activeTurnId = commandId;
          started.resolve();
          onTurn?.(emit);
          if (!acknowledgeTurn) return await new Promise<Record<string, unknown>>(() => {});
          return { turnId: commandId };
        }
        return {};
      }),
      request: vi.fn(async () => ({})),
      mintCommandId,
      onNotification: (nextHandler) => {
        handler = nextHandler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    close: vi.fn(async () => {
      closed.resolve();
    }),
    exited: new Promise(() => {}),
  };
  const createHost = vi.fn(async () => host);
  const make = makeMuseTextGeneration(settings, {
    createHost,
    ...(modelCatalog ? { modelCatalog } : {}),
  });
  return {
    host,
    createHost,
    started: started.promise,
    closeConnection: closed.resolve,
    emit,
    make,
  };
}

const finish =
  (text: string) => (emit: (method: string, params: Record<string, unknown>) => void) => {
    emit("item/updated", { item: { itemId: "answer", kind: "agentMessage", text: "partial" } });
    emit("item/completed", {
      item: { itemId: "answer", kind: "agentMessage", revision: 2, text },
    });
    emit("turn/completed", { terminal: "completed" });
  };

it.layer(NodeServices.layer)("Muse text generation", (it) => {
  it.effect("validates the final item once and closes an isolated restrictive host", () =>
    Effect.gen(function* () {
      const test = fixture(finish('{"title":"Fix login form"}'));
      const service = yield* test.make;
      expect(yield* service.generateThreadTitle(titleInput)).toEqual({
        title: "Fix login form",
      });
      expect(test.createHost).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true, sessionLogging: true }),
      );
      expect(test.createHost).not.toHaveBeenCalledWith(
        expect.objectContaining({ cwd: titleInput.cwd }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "session/start",
        expect.objectContaining({
          providerId: "meta",
          modelId: modelSelection.model,
          approvalMode: "denyUnmatched",
        }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({
          reasoningEffort: "high",
        }),
        { commandId: "turn-1" },
      );
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("settles when the transport closes before completion", () =>
    Effect.gen(function* () {
      const test = fixture();
      const service = yield* test.make;
      const pending = yield* service
        .generateThreadTitle(titleInput)
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => test.started);
      test.closeConnection();
      expect(yield* Fiber.join(pending)).toMatchObject({ _tag: "TextGenerationError" });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("gives up on an unanswered branch name after its response timeout", () =>
    Effect.gen(function* () {
      const test = fixture();
      const service = yield* test.make;
      const pending = yield* service
        .generateBranchName({ ...titleInput, responseTimeout: "20 seconds" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => test.started);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: "TextGenerationError",
        detail: "Timed out after 20 seconds.",
      });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("denies approval requests and fails the noninteractive request", () =>
    Effect.gen(function* () {
      const test = fixture((emit) =>
        emit("approval/requested", {
          approvalId: "approval-1",
          currentRequirementId: "requirement-1",
          availableChoices: [{ choiceId: "deny-1", decision: "denied" }],
        }),
      );
      const service = yield* test.make;
      expect(yield* service.generateThreadTitle(titleInput).pipe(Effect.flip)).toMatchObject({
        _tag: "TextGenerationError",
      });
      expect(test.host.connection.command).toHaveBeenCalledWith("approval/decide", {
        sessionId: "session-1",
        approvalId: "approval-1",
        requirementId: "requirement-1",
        choiceId: "deny-1",
      });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  const FeatureOutput = Schema.Struct({ name: Schema.String }) as Schema.Codec<unknown, unknown>;
  const featureInput = (selection = modelSelection) => ({
    cwd: "/project/should-not-be-used",
    prompt: "Return a feature name.",
    outputSchema: FeatureOutput,
    modelSelection: selection,
  });
  const catalog = Effect.succeed([
    {
      slug: modelSelection.model,
      name: "Contributor",
      isCustom: false,
      capabilities: museModelCapabilities(),
    },
  ] satisfies ReadonlyArray<ServerProviderModel>);

  it.effect("generates a feature with the exact selected model in an isolated host", () =>
    Effect.gen(function* () {
      const usage = { inputTokens: 30, outputTokens: 7, cachedTokens: 11, reasoningTokens: 3 };
      const test = fixture(
        (emit) => {
          emit("turn/completed", {
            turnId: "other",
            terminal: "completed",
            usage: { ...usage, inputTokens: 800 },
          });
          emit("item/completed", {
            item: { itemId: "answer", kind: "agentMessage", text: '{"name":"demo"}' },
          });
          emit("turn/completed", { terminal: "completed", usage });
        },
        true,
        catalog,
      );
      const service = yield* test.make;
      const reports: TurnTokenUsage[] = [];
      expect(
        yield* service.generateFeature!(featureInput()).pipe(
          Effect.provideService(ReportUsage, (value) =>
            Effect.sync(() => {
              reports.push(value);
            }),
          ),
        ),
      ).toEqual({ name: "demo" });
      expect(reports).toEqual([
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 30,
          outputTokens: 7,
          cachedInputTokens: 11,
          reasoningTokens: 3,
        },
      ]);
      expect(test.createHost).not.toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/project/should-not-be-used" }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "session/start",
        expect.objectContaining({ modelId: modelSelection.model, approvalMode: "denyUnmatched" }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({
          reasoningEffort: "high",
          input: [
            expect.objectContaining({ text: expect.stringContaining("Return a feature name.") }),
          ],
        }),
        { commandId: "turn-1" },
      );
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("retains a single partial progress snapshot when a Muse feature stops", () =>
    Effect.gen(function* () {
      const test = fixture(undefined, true, catalog);
      const service = yield* test.make;
      const reports: TurnTokenUsage[] = [];
      const fiber = yield* service.generateFeature!(featureInput()).pipe(
        Effect.provideService(ReportUsage, (value) =>
          Effect.sync(() => {
            reports.push(value);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.promise(() => test.started);
      const progress = {
        promptTokens: 21,
        usage: { inputTokens: 4, outputTokens: 2, cachedTokens: 1, reasoningTokens: 1 },
      };
      test.emit("session/tokenUsage", progress);
      test.emit("session/tokenUsage", progress);
      test.emit("session/tokenUsage", { ...progress, sessionId: "foreign", promptTokens: 900 });
      yield* Fiber.interrupt(fiber);
      expect(reports).toEqual([
        {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 21,
          outputTokens: 2,
          cachedInputTokens: 1,
          reasoningTokens: 1,
        },
      ]);
    }),
  );

  it.effect("rejects a feature request for a model missing from the catalog", () =>
    Effect.gen(function* () {
      const test = fixture(finish('{"name":"demo"}'));
      const service = yield* test.make;
      const error = yield* service.generateFeature!(featureInput()).pipe(
        Effect.asVoid,
        Effect.flip,
      );
      expect(error).toMatchObject({ operation: "generateFeature" });
      expect(test.createHost).not.toHaveBeenCalled();
    }),
  );

  it.effect("rejects a feature request whose reasoning effort the model cannot honor", () =>
    Effect.gen(function* () {
      const test = fixture(finish('{"name":"demo"}'), true, catalog);
      const service = yield* test.make;
      const error = yield* service.generateFeature!(
        featureInput(
          createModelSelection(ProviderInstanceId.make("muse"), modelSelection.model, [
            { id: "reasoningEffort", value: "ultra" },
          ]),
        ),
      ).pipe(Effect.asVoid, Effect.flip);
      expect(error).toMatchObject({ operation: "generateFeature" });
      expect(error.detail).toContain("reasoning effort 'ultra'");
      expect(test.createHost).not.toHaveBeenCalled();
    }),
  );
});
