import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "effect-rstest";
import { EnvironmentId, SecretRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BrowserCredentialError } from "@t3tools/contracts/browserCredential";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Targets from "./BrowserCredentialTargets.ts";

const environmentId = EnvironmentId.make("credential-environment");
const caller = {
  environmentId,
  thread: {
    threadId: ThreadId.make("credential-thread"),
    providerSessionId: "credential-provider-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};
const secretRef = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
const layer = Layer.effect(Targets.BrowserCredentialTargets, Targets.make(environmentId)).pipe(
  Layer.provide(NodeCrypto.layer),
);

const setup = Effect.gen(function* () {
  const targets = yield* Targets.BrowserCredentialTargets;
  const invalidated = yield* Deferred.make<void>();
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const state = { current: true, fills: 0, reads: 0, blockNativeReply: false, closes: 0 };
  const validate = Effect.suspend(() =>
    state.current ? Effect.void : Effect.fail(new BrowserCredentialError({ reason: "stale" })),
  );
  yield* targets.register({
    id: "server-browser",
    capture: () =>
      Effect.succeed({
        identity: {
          adapterId: "server-browser",
          executionHostId: "host",
          browserSessionId: "session",
          sessionGeneration: 1,
          profileId: "profile",
          tabId: "tab",
          tabIncarnation: "incarnation",
          frameId: "frame",
          documentId: "document",
          fieldId: "field",
          origin: "https://account.example.test",
          formActionOrigin: "https://account.example.test",
          fieldName: "Password",
          fieldType: "password" as const,
        },
        validate,
        awaitInvalidation: Deferred.await(invalidated),
        close: Effect.sync(() => {
          state.closes++;
        }),
        fill: (_value, approvalValid, onSend) =>
          Effect.gen(function* () {
            yield* approvalValid;
            onSend();
            state.fills++;
            yield* Deferred.succeed(entered, undefined);
            if (state.blockNativeReply) yield* Deferred.await(release);
            return "filled" as const;
          }),
      }),
  });
  const binding = yield* targets.prepare(caller, { tabId: "tab", selector: "#password" });
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
  const fill = targets.fill(caller, { useId: binding.useId, secretRef }, (_binding, sink) =>
    Effect.gen(function* () {
      state.reads++;
      yield* sink("synthetic-password", Effect.void);
    }),
  );
  const invalidate = Effect.sync(() => {
    state.current = false;
  }).pipe(Effect.andThen(Deferred.succeed(invalidated, undefined)));
  return { targets, binding, fill, state, entered, release, invalidate };
});

it.effect("only the bound caller and card can consume once; replay returns metadata", () =>
  Effect.gen(function* () {
    const { targets, binding, fill, state } = yield* setup;
    assert.equal((yield* fill.pipe(Effect.flip)).reason, "unavailable");
    yield* targets.bindRequest(caller, binding.useId, "card");
    for (const other of [
      { ...caller, environmentId: EnvironmentId.make("other-environment") },
      { ...caller, thread: { ...caller.thread, providerSessionId: "other-session" } },
      { ...caller, thread: { ...caller.thread, threadId: ThreadId.make("other-thread") } },
    ]) {
      assert.equal(
        (yield* targets.bindRequest(other, binding.useId, "card").pipe(Effect.flip)).reason,
        "unavailable",
      );
    }
    assert.equal(
      (yield* targets
        .validateRequest({ ...binding, fieldId: "replacement" }, "card")
        .pipe(Effect.flip)).reason,
      "unavailable",
    );
    assert.equal(
      (yield* targets.validateRequest(binding, "other-card").pipe(Effect.flip)).reason,
      "unavailable",
    );
    yield* targets.validateRequest(binding, "card");
    assert.deepEqual(yield* fill, { useId: binding.useId, outcome: "filled", replayed: false });
    assert.deepEqual(yield* fill, { useId: binding.useId, outcome: "filled", replayed: true });
    assert.equal(state.fills, 1);
    assert.equal(state.reads, 1);
    assert.equal(state.closes, 1);
    assert.equal(
      (yield* targets.validateRequest(binding, "card").pipe(Effect.flip)).reason,
      "unavailable",
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a concurrent claimant and different ref cannot repeat a dispatched fill", () =>
  Effect.gen(function* () {
    const { targets, binding, fill, state, entered, release } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    state.blockNativeReply = true;
    const first = yield* fill.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    // Only the first reply waits, so a second fill that got through fails here instead of hanging.
    state.blockNativeReply = false;
    const second = yield* fill.pipe(Effect.result);
    assert.equal(state.fills, 1);
    assert.equal(second._tag === "Failure" ? second.failure.reason : second._tag, "already_used");
    yield* Deferred.succeed(release, undefined);
    assert.equal((yield* Fiber.join(first)).outcome, "filled");
    assert.equal(
      (yield* targets
        .fill(
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
          caller,
          {
            useId: binding.useId,
            secretRef: SecretRef.make("secret-ref:abcdef0123456789abcdef0123456789"),
          },
          () => Effect.die("A new ref repeated the fill"),
        )
        .pipe(Effect.flip)).reason,
      "already_used",
    );
    assert.equal(state.fills, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("navigation during a provider await refuses the sink and spends the attempt", () =>
  Effect.gen(function* () {
    const { targets, binding, state, invalidate } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    const reading = yield* Deferred.make<void>();
    const releaseRead = yield* Deferred.make<void>();
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
    const fill = targets.fill(caller, { useId: binding.useId, secretRef }, (_binding, sink) =>
      Effect.gen(function* () {
        state.reads++;
        yield* Deferred.succeed(reading, undefined);
        yield* Deferred.await(releaseRead);
        yield* sink("synthetic-password", Effect.void);
      }),
    );
    const first = yield* fill.pipe(Effect.forkChild);
    yield* Deferred.await(reading);
    yield* invalidate;
    assert.equal((yield* Fiber.join(first).pipe(Effect.flip)).reason, "stale");
    yield* Deferred.succeed(releaseRead, undefined);
    assert.equal((yield* fill).outcome, "refused");
    assert.equal(state.reads, 1);
    assert.equal(state.fills, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a page that reacts to its filled value does not undo the fill", () =>
  Effect.gen(function* () {
    const { targets, binding, state, invalidate } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    const receipt = yield* targets.fill(
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
      caller,
      { useId: binding.useId, secretRef },
      (_binding, sink) =>
        sink("synthetic-password", Effect.void).pipe(
          Effect.andThen(invalidate),
          // The approval checks its field once more after the sink returns.
          Effect.andThen(targets.validateRequest(binding, "card")),
        ),
    );
    assert.equal(receipt.outcome, "filled");
    assert.equal(state.fills, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a page that moves on with the value leaves the fill uncertain, never stale", () =>
  Effect.gen(function* () {
    const { targets, binding, fill, state, entered, invalidate } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    state.blockNativeReply = true;
    const first = yield* fill.pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* invalidate;
    assert.deepEqual(yield* Fiber.join(first), {
      useId: binding.useId,
      outcome: "uncertain",
      replayed: false,
    });
    assert.deepEqual(yield* fill, { useId: binding.useId, outcome: "uncertain", replayed: true });
    assert.equal(state.fills, 1);
    assert.equal(state.reads, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("expired or cancelled captures never read credentials", () =>
  Effect.gen(function* () {
    const { targets, binding, fill, state } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    const ended = yield* targets.awaitEnd(binding).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");
    assert.equal(yield* Fiber.join(ended), "expired");
    assert.equal((yield* fill.pipe(Effect.flip)).reason, "expired");
    assert.equal((yield* fill).outcome, "refused");
    assert.equal(state.reads, 0);
    assert.equal(state.fills, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("an approval that ends after the value was sent still reports what happened", () =>
  Effect.gen(function* () {
    const { targets, binding, state } = yield* setup;
    yield* targets.bindRequest(caller, binding.useId, "card");
    const seen: Array<string> = [];
    const receipt = yield* targets.fill(
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
      caller,
      { useId: binding.useId, secretRef },
      (_binding, sink, outcome) =>
        Effect.gen(function* () {
          seen.push(outcome());
          yield* sink("synthetic-password", Effect.void);
          seen.push(outcome());
          return yield* new BrowserCredentialError({ reason: "unavailable" });
        }),
    );
    assert.equal(receipt.outcome, "filled");
    assert.deepEqual(seen, ["refused", "filled"]);
    assert.equal(state.fills, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
