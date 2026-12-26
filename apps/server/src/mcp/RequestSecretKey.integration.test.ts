import { assert, describe, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as BrowserCredentialTargets from "../preview/BrowserCredentialTargets.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const projectId = ProjectId.make("project:secret-key");
const at = "2026-12-23T00:00:00.000Z";
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Runs here never reach a provider"),
};
const callerId = ThreadId.make("thread:caller");
const makeLayer = (
  wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"],
) => {
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    name: "secret-key",
    prefix: "t3-secret-key-",
    manualScheduling: true,
    databaseLayer: SqlitePersistence.layerMemory,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
    providerRegistry: ProviderRegistryMock.layer([
      {
        instanceId,
        driver: adapter.driver,
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: at,
        models: [],
        slashCommands: [],
        skills: [],
      },
    ]),
  });
  const threads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, wrapThreads ?? ((real) => real)),
  );
  return McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(DocumentText.layer),
    Layer.provide(threads),
    Layer.provideMerge(
      Layer.effect(
        BrowserCredentialTargets.BrowserCredentialTargets,
        BrowserCredentialTargets.make(scope.environmentId),
      ),
    ),
    Layer.provideMerge(base),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "secret-key-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "secret-key-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration", "preview"]),
  issuedAt: 0,
  requestNamespace: "session-1",
  thread: { threadId: callerId, providerSessionId: "session-1", providerInstanceId: instanceId },
  client: undefined,
};

const setup = Effect.fn("setup")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const secrets = yield* SecretRequests.SecretRequests;
  const server = yield* McpServer.McpServer;
  const sink = yield* EventSink.EventSinkV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Secret keys",
      workspaceRoot: "/secret-keys",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId: callerId,
    projectId,
    title: "Caller",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send"),
    threadId: callerId,
    messageId: MessageId.make("send"),
    text: "Work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const ask = (args: Record<string, unknown>) =>
    server
      .callTool({
        name: "request_secret",
        arguments: { reason: "Needed", timeoutMs: 60_000, clientRequestId: "key", ...args },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.map((result) => ({
          failed: result.isError === true,
          text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          value: (result.structuredContent ?? {}) as Record<string, unknown>,
        })),
      );
  const cards = threads
    .getThreadRecords(callerId, ["turnItems"], {
      turnItemTypes: ["secret_request"],
      messageRoles: [],
    })
    .pipe(
      Effect.map(({ turnItems }) => turnItems.filter((item) => item.type === "secret_request")),
    );
  const opened = (count: number) =>
    sink.stream({ threadId: callerId, afterSequence: 0, eventType: "turn-item.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "secret_request" &&
          event.payload.secretStatus === "pending",
      ),
      Stream.take(count),
      Stream.runDrain,
    );
  const answer = (turnItemId: TurnItemId, secret: string) =>
    secrets.answer({ threadId: callerId, turnItemId, answer: { type: "save", secret } });
  /** A call that wrongly waits on a card ends at its timeout, so it fails here instead of hanging. */
  const refused = (args: Record<string, unknown>) =>
    Effect.gen(function* () {
      const call = yield* ask({ ...args, timeoutMs: 1_000 }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("2 seconds");
      const { failed, text } = yield* Fiber.join(call);
      assert.isTrue(failed, `${JSON.stringify(args)} was answered with ${text}`);
      assert.match(text, /invalid_request.*different request/);
    });
  return { ask, cards, opened, answer, refused };
});

/** Captures a field in a fake page, as `preview_prepare_credential` does. */
const captureField = Effect.fn("captureField")(function* (selector: string) {
  const targets = yield* BrowserCredentialTargets.BrowserCredentialTargets;
  yield* (
    targets
      .register({
        id: "server-browser",
        capture: (_caller, input) =>
          Effect.succeed({
            identity: {
              executionHostId: "host",
              adapterId: "server-browser",
              browserSessionId: "session",
              sessionGeneration: 1,
              profileId: "profile",
              tabId: input.tabId,
              tabIncarnation: "incarnation",
              frameId: "frame",
              documentId: "document",
              fieldId: input.selector,
              origin: "https://account.example.test",
              formActionOrigin: "https://account.example.test",
              fieldName: input.selector,
              fieldType: "password",
            },
            validate: Effect.void,
            awaitInvalidation: Effect.never,
            fill: () => Effect.succeed("filled" as const),
            close: Effect.void,
          }),
      })
      // A second field on the same page finds the adapter registered.
      .pipe(Effect.ignore)
  );
  return yield* targets.prepare(
    { environmentId: scope.environmentId, thread: scope.thread! },
    { tabId: "tab", selector },
  );
});

describe("a request key for request_secret", () => {
  it.effect.each(["file", "secretRef"] as const)(
    "answers only the request its card showed, by %s",
    (delivery) =>
      Effect.gen(function* () {
        const { ask, cards, opened, answer, refused } = yield* setup();
        const first = {
          label: "API key",
          reason: "For OpenAI",
          placeholder: "sk-",
          url: "https://platform.openai.com",
          delivery,
        };
        const { placeholder: _placeholder, ...noPlaceholder } = first;
        const { url: _url, ...noUrl } = first;
        const others = [
          { ...first, label: "Database password" },
          { ...first, reason: "For Anthropic" },
          { ...first, placeholder: "sk-ant-" },
          noPlaceholder,
          { ...first, url: "https://console.anthropic.com" },
          noUrl,
          { ...first, delivery: delivery === "file" ? "secretRef" : "file" },
          { ...first, delivery: "file", fields: [{ name: "key", label: "Key" }] },
        ];
        // A call waits an hour at most; the first one must outlast every refused one.
        const asking = yield* ask({ ...first, timeoutMs: 3_600_000 }).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* opened(1);
        for (const other of others) {
          yield* refused(other);
          assert.deepInclude((yield* cards)[0]!, { secretStatus: "pending", reason: "For OpenAI" });
        }
        yield* answer((yield* cards)[0]!.id, "openai-value");
        yield* TestClock.adjust("2 seconds");
        const saved = yield* Fiber.join(asking);
        assert.isFalse(saved.failed, saved.text);
        for (const other of others) yield* refused(other);
        // The same request still gets its own answer, without another card.
        assert.deepEqual((yield* ask(first)).value, saved.value);
        assert.lengthOf(yield* cards, 1);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("compares every part of a field the card shows", () =>
    Effect.gen(function* () {
      const { ask, cards, opened, refused } = yield* setup();
      const field = { name: "user", label: "Email", placeholder: "you@", secret: false };
      const form = (...fields: ReadonlyArray<Record<string, unknown>>) => ({
        label: "Login",
        fields,
      });
      yield* ask({ ...form(field), timeoutMs: 3_600_000 }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* opened(1);
      for (const other of [
        { ...field, name: "email" },
        { ...field, label: "Work email" },
        { ...field, placeholder: "me@" },
        { ...field, secret: true },
        { ...field, optional: true },
      ])
        yield* refused(form(other));
      yield* refused(form(field, { name: "password", label: "Password" }));
      yield* refused({ label: "Login", delivery: "file" });
      assert.deepInclude((yield* cards)[0]!, { secretStatus: "pending" });
    }).pipe(Effect.provide(makeLayer())),
  );

  /** Holds the first call where it opens its card, until `release`. */
  const heldOpening = Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const firstOpened = yield* Deferred.make<void>();
    let arrived = 0;
    const layer = makeLayer((real) => ({
      ...real,
      dispatch: (command) => {
        if (command.type !== "secret_request.record" || command.secretStatus !== "pending")
          return real.dispatch(command);
        arrived += 1;
        return arrived === 1
          ? Deferred.await(release).pipe(
              Effect.andThen(real.dispatch(command)),
              Effect.ensuring(Deferred.succeed(firstOpened, undefined)),
            )
          : Deferred.await(firstOpened).pipe(Effect.andThen(real.dispatch(command)));
      },
    }));
    // Real time, so the second call gets as far as it can while the first one is held.
    const openBoth = TestClock.withLive(Effect.sleep("100 millis")).pipe(
      Effect.andThen(Deferred.succeed(release, undefined)),
    );
    return { layer, openBoth };
  });

  it.effect("answers only one of two requests made before either had a card", () =>
    Effect.gen(function* () {
      const { layer, openBoth } = yield* heldOpening;
      yield* Effect.gen(function* () {
        const { ask, cards, opened, answer } = yield* setup();
        const call = (reason: string) =>
          ask({ label: "API key", reason, delivery: "file" }).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
        const calls = [yield* call("For OpenAI"), yield* call("For Anthropic")] as const;
        yield* openBoth;
        yield* opened(1);
        const card = (yield* cards)[0]!;
        yield* answer(card.id, "one-value");
        yield* TestClock.adjust("2 seconds");
        const results = [yield* Fiber.join(calls[0]), yield* Fiber.join(calls[1])];
        const winner = card.reason === "For OpenAI" ? 0 : 1;
        assert.isFalse(results[winner]!.failed, results[winner]!.text);
        assert.isTrue(results[1 - winner]!.failed, results[1 - winner]!.text);
        assert.match(results[1 - winner]!.text, /invalid_request.*different request/);
        assert.lengthOf(yield* cards, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a refused browser request leaves its field for a new key", () =>
    Effect.gen(function* () {
      const { layer, openBoth } = yield* heldOpening;
      yield* Effect.gen(function* () {
        const { ask, cards, opened } = yield* setup();
        const { useId } = yield* captureField("password");
        const wait = { label: "Password", timeoutMs: 3_600_000 };
        yield* ask(wait).pipe(Effect.forkChild({ startImmediately: true }));
        const browser = yield* ask({ ...wait, browserUseId: useId }).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* openBoth;
        yield* opened(1);
        const refused = yield* Fiber.join(browser);
        assert.match(refused.text, /invalid_request.*different request/);
        yield* ask({ ...wait, browserUseId: useId, clientRequestId: "new" }).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* opened(2);
        assert.deepEqual(
          (yield* cards).map((card) => [card.browserUse?.useId, card.secretStatus]),
          [
            [undefined, "pending"],
            [useId, "pending"],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("a browser card answers only for its own field, whatever page the agent names", () =>
    Effect.gen(function* () {
      const { ask, cards, opened, refused } = yield* setup();
      const own = yield* captureField("password");
      const other = yield* captureField("pin");
      const browser = { label: "Password", browserUseId: own.useId };
      yield* ask({ ...browser, timeoutMs: 3_600_000 }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* opened(1);
      yield* refused({ label: "Password" });
      yield* refused({ ...browser, browserUseId: other.useId });
      const again = yield* ask({
        ...browser,
        url: "https://claimed.example",
        timeoutMs: 1_000,
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* Fiber.join(again)).value.status, "timed_out");
      // The refused field was never used, so a new key can still ask for it.
      yield* ask({
        label: "Password",
        browserUseId: other.useId,
        clientRequestId: "other",
        timeoutMs: 3_600_000,
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* opened(2);
      assert.deepEqual(
        (yield* cards).map((card) => [card.browserUse?.useId, card.url, card.secretStatus]),
        [
          [own.useId, own.origin, "pending"],
          [other.useId, other.origin, "pending"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect.each(["its own", "another request's"] as const)(
    "a failed read closes only a card the call opened: %s",
    (whose) =>
      Effect.gen(function* () {
        let failing = false;
        let opens = 0;
        const layer = makeLayer((real) => ({
          ...real,
          dispatch: (command) =>
            real.dispatch(command).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (command.type !== "secret_request.record") return;
                  opens += 1;
                  if (whose === "its own" && opens === 1) failing = true;
                }),
              ),
            ),
          getThreadRecords: (threadId, fields, filter) =>
            Effect.suspend(() => {
              if (!failing || !fields.some((field) => field === "turnItems"))
                return real.getThreadRecords(threadId, fields, filter);
              failing = false;
              return Effect.die("The read failed");
            }),
        }));
        yield* Effect.gen(function* () {
          const { ask, cards, opened } = yield* setup();
          const first = yield* ask({ label: "API key", timeoutMs: 3_600_000 }).pipe(
            Effect.exit,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* opened(1);
          if (whose === "its own") {
            yield* Fiber.join(first);
            assert.equal((yield* cards)[0]!.secretStatus, "cancelled");
            return;
          }
          failing = true;
          yield* ask({ label: "Another", timeoutMs: 1_000 }).pipe(Effect.exit);
          assert.isFalse(failing);
          assert.equal((yield* cards)[0]!.secretStatus, "pending");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a call that times out leaves the card to an identical call still waiting", () =>
    Effect.gen(function* () {
      const { ask, cards, opened, answer } = yield* setup();
      const targets = yield* BrowserCredentialTargets.BrowserCredentialTargets;
      const field = yield* captureField("password");
      const both = Effect.fnUntraced(function* (args: Record<string, unknown>, count: number) {
        const [short, long] = [
          yield* ask({ ...args, timeoutMs: 1_000 }).pipe(
            Effect.forkChild({ startImmediately: true }),
          ),
          yield* ask({ ...args, timeoutMs: 60_000 }).pipe(
            Effect.forkChild({ startImmediately: true }),
          ),
        ];
        yield* opened(count);
        yield* TestClock.adjust("2 seconds");
        assert.equal((yield* Fiber.join(short)).value.status, "timed_out");
        const card = (yield* cards).at(-1)!;
        assert.equal(card.secretStatus, "pending");
        return { long, card };
      });
      const typed = yield* both({ label: "API key", delivery: "file" }, 1);
      yield* answer(typed.card.id, "value");
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* Fiber.join(typed.long)).value.status, "saved");

      const browser = yield* both(
        { label: "Password", browserUseId: field.useId, clientRequestId: "browser" },
        2,
      );
      yield* targets.validateRequest(field, browser.card.id);
      // The last one to give up closes it.
      yield* TestClock.adjust("61 seconds");
      assert.equal((yield* Fiber.join(browser.long)).value.status, "timed_out");
      assert.equal((yield* cards).at(-1)!.secretStatus, "cancelled");
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.effect("returns a pasted value's file only for that value", () =>
    Effect.gen(function* () {
      const { ask, cards, refused } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const pasted = yield* ask({ label: "Pasted", value: "first" });
      assert.isFalse(pasted.failed, pasted.text);
      assert.deepEqual((yield* ask({ label: "Pasted", value: "first" })).value, pasted.value);
      yield* refused({ label: "Pasted", value: "second" });
      assert.equal(yield* fs.readFileString(pasted.value.file as string), "first");
      assert.isEmpty(yield* cards);
    }).pipe(Effect.provide(makeLayer())),
  );
});
