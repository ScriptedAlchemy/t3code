import type { EnvironmentId, SecretRef } from "@t3tools/contracts/baseSchemas";
import {
  BrowserCredentialBinding,
  BrowserCredentialError,
  type BrowserCredentialPrepareInput,
  type BrowserCredentialReceipt,
} from "@t3tools/contracts/browserCredential";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";

const TTL_MS = 2 * 60_000;
const MAX_TARGETS = 256;
const unavailable = () => new BrowserCredentialError({ reason: "unavailable" });
const decodeBinding = Schema.decodeUnknownSync(BrowserCredentialBinding);

export interface CapturedCredentialTarget {
  readonly identity: Omit<
    BrowserCredentialBinding,
    "version" | "useId" | "environmentId" | "threadId"
  >;
  readonly validate: Effect.Effect<void, BrowserCredentialError>;
  readonly awaitInvalidation: Effect.Effect<void>;
  /** Calls `onSend` immediately before the value leaves for the page, and fails only before that. */
  readonly fill: (
    value: string,
    validate: Effect.Effect<void, BrowserCredentialError>,
    onSend: () => void,
  ) => Effect.Effect<BrowserCredentialReceipt["outcome"], BrowserCredentialError>;
  readonly close: Effect.Effect<void>;
}

export interface BrowserCredentialAdapter {
  readonly id: string;
  readonly capture: (
    caller: McpThreadCaller,
    input: BrowserCredentialPrepareInput,
  ) => Effect.Effect<CapturedCredentialTarget, BrowserCredentialError, Scope.Scope>;
}

export interface BrowserCredentialCaller {
  readonly environmentId: EnvironmentId;
  readonly thread: McpThreadCaller;
}

type Sink = (
  value: string,
  validate: Effect.Effect<void, BrowserCredentialError>,
) => Effect.Effect<void, BrowserCredentialError>;

export class BrowserCredentialTargets extends Context.Service<
  BrowserCredentialTargets,
  {
    readonly register: (
      adapter: BrowserCredentialAdapter,
    ) => Effect.Effect<void, BrowserCredentialError, Scope.Scope>;
    readonly prepare: (
      caller: BrowserCredentialCaller,
      input: BrowserCredentialPrepareInput,
    ) => Effect.Effect<BrowserCredentialBinding, BrowserCredentialError>;
    readonly bindRequest: (
      caller: BrowserCredentialCaller,
      useId: string,
      requestId: string,
    ) => Effect.Effect<BrowserCredentialBinding, BrowserCredentialError>;
    readonly cancel: (caller: BrowserCredentialCaller, useId: string) => Effect.Effect<void>;
    readonly validateRequest: (
      binding: BrowserCredentialBinding,
      requestId: string,
    ) => Effect.Effect<void, BrowserCredentialError>;
    /** Waits until the captured field can no longer be filled, and says why. */
    readonly awaitEnd: (binding: BrowserCredentialBinding) => Effect.Effect<"expired" | "revoked">;
    readonly fill: <E, R>(
      caller: BrowserCredentialCaller,
      input: { readonly useId: string; readonly secretRef: SecretRef },
      consume: (
        binding: BrowserCredentialBinding,
        sink: Sink,
        outcome: () => BrowserCredentialReceipt["outcome"],
      ) => Effect.Effect<void, E, R>,
    ) => Effect.Effect<BrowserCredentialReceipt, E | BrowserCredentialError, R>;
  }
>()("t3/preview/BrowserCredentialTargets") {}

export const make = Effect.fn("BrowserCredentialTargets.make")(function* (
  environmentId: EnvironmentId,
) {
  const random = yield* SecureRandom.SecureRandom;
  const adapters = new Map<string, BrowserCredentialAdapter>();
  let open = true;
  let preparing = 0;
  interface Capture {
    readonly adapter: BrowserCredentialAdapter;
    readonly target: CapturedCredentialTarget;
    readonly binding: BrowserCredentialBinding;
    readonly caller: BrowserCredentialCaller;
    readonly expiresAt: number;
    requestId?: string;
    phase: "prepared" | "claimed" | "settled";
    secretRef?: SecretRef;
    receipt?: BrowserCredentialReceipt;
  }
  const captures = new Map<string, Capture>();
  const sameCaller = (left: BrowserCredentialCaller, right: BrowserCredentialCaller) =>
    left.environmentId === environmentId &&
    left.environmentId === right.environmentId &&
    left.thread.threadId === right.thread.threadId &&
    left.thread.providerSessionId === right.thread.providerSessionId &&
    left.thread.providerInstanceId === right.thread.providerInstanceId &&
    left.thread.subagent === right.thread.subagent;

  const validate = Effect.fn("BrowserCredentialTargets.validate")(function* (capture: Capture) {
    if (!open || adapters.get(capture.adapter.id) !== capture.adapter) return yield* unavailable();
    if ((yield* Clock.currentTimeMillis) >= capture.expiresAt)
      return yield* new BrowserCredentialError({ reason: "expired" });
    yield* capture.target.validate;
    if (!open || adapters.get(capture.adapter.id) !== capture.adapter) return yield* unavailable();
    if ((yield* Clock.currentTimeMillis) >= capture.expiresAt)
      return yield* new BrowserCredentialError({ reason: "expired" });
  });

  const find = (caller: BrowserCredentialCaller, useId: string) => {
    const capture = captures.get(useId);
    return capture !== undefined && sameCaller(caller, capture.caller) ? capture : undefined;
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      open = false;
      adapters.clear();
      yield* Effect.forEach(captures.values(), (capture) => capture.target.close, {
        discard: true,
      });
      captures.clear();
    }),
  );

  const register: BrowserCredentialTargets["Service"]["register"] = Effect.fn(
    "BrowserCredentialTargets.register",
  )(function* (adapter) {
    if (!open || adapters.has(adapter.id)) return yield* unavailable();
    adapters.set(adapter.id, adapter);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (adapters.get(adapter.id) !== adapter) return;
        adapters.delete(adapter.id);
        for (const capture of captures.values()) {
          if (capture.adapter === adapter) yield* capture.target.close;
        }
      }),
    );
  }, Effect.uninterruptible);

  const prepare: BrowserCredentialTargets["Service"]["prepare"] = Effect.fn(
    "BrowserCredentialTargets.prepare",
  )(function* (caller, input) {
    caller = Object.freeze({
      environmentId: caller.environmentId,
      thread: Object.freeze({ ...caller.thread }),
    });
    input = Object.freeze({ ...input });
    if (caller.environmentId !== environmentId) return yield* unavailable();
    const now = yield* Clock.currentTimeMillis;
    for (const [id, capture] of captures) {
      if (capture.phase !== "claimed" && capture.expiresAt <= now) {
        captures.delete(id);
        yield* capture.target.close;
      }
    }
    const adapter = adapters.get("server-browser");
    if (adapter === undefined) return yield* new BrowserCredentialError({ reason: "unsupported" });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (!open || captures.size + preparing >= MAX_TARGETS) return yield* unavailable();
        preparing++;
        return yield* Effect.gen(function* () {
          const useId = yield* restore(random.uuidV4());
          const scope = yield* Scope.make();
          return yield* Effect.gen(function* () {
            const acquired = yield* restore(
              adapter.capture(caller.thread, input).pipe(Effect.provideService(Scope.Scope, scope)),
            );
            yield* Scope.addFinalizer(scope, acquired.close);
            const target: CapturedCredentialTarget = {
              ...acquired,
              close: Scope.close(scope, Exit.void),
            };
            if (!open || adapters.get(adapter.id) !== adapter) return yield* unavailable();
            yield* restore(target.validate);
            const binding = yield* Effect.try({
              try: () =>
                Object.freeze(
                  decodeBinding({
                    ...target.identity,
                    version: 1,
                    useId,
                    environmentId,
                    threadId: caller.thread.threadId,
                  }),
                ),
              catch: () => unavailable(),
            });
            if (binding.adapterId !== adapter.id || binding.tabId !== input.tabId)
              return yield* unavailable();
            captures.set(useId, {
              adapter,
              target,
              binding,
              caller,
              expiresAt: now + TTL_MS,
              phase: "prepared",
            });
            return binding;
          }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              preparing--;
            }),
          ),
        );
      }),
    );
  });

  const bindRequest: BrowserCredentialTargets["Service"]["bindRequest"] = Effect.fn(
    "BrowserCredentialTargets.bindRequest",
  )(function* (caller, useId, requestId) {
    const capture = find(caller, useId);
    if (capture === undefined) return yield* unavailable();
    const available = () =>
      capture.phase === "prepared" &&
      (capture.requestId === undefined || capture.requestId === requestId);
    if (!available()) return yield* new BrowserCredentialError({ reason: "already_used" });
    yield* validate(capture);
    if (!available()) return yield* new BrowserCredentialError({ reason: "already_used" });
    capture.requestId = requestId;
    return capture.binding;
  });

  const cancel: BrowserCredentialTargets["Service"]["cancel"] = Effect.fn(
    "BrowserCredentialTargets.cancel",
  )(function* (caller, useId) {
    const capture = find(caller, useId);
    if (capture === undefined) return;
    if (capture.phase === "prepared") {
      capture.phase = "settled";
      capture.receipt = { useId, outcome: "refused", replayed: false };
    }
    yield* capture.target.close;
  });

  const sameBinding = Schema.toEquivalence(BrowserCredentialBinding);
  const validateRequest: BrowserCredentialTargets["Service"]["validateRequest"] = Effect.fn(
    "BrowserCredentialTargets.validateRequest",
  )(function* (binding, requestId) {
    const capture = captures.get(binding.useId);
    if (capture === undefined || !sameBinding(capture.binding, binding))
      return yield* unavailable();
    const available = () => capture.requestId === requestId && capture.phase !== "settled";
    if (!available()) return yield* unavailable();
    yield* validate(capture);
    if (!available()) return yield* unavailable();
  });

  const awaitEnd: BrowserCredentialTargets["Service"]["awaitEnd"] = Effect.fn(
    "BrowserCredentialTargets.awaitEnd",
  )(function* (binding) {
    const capture = captures.get(binding.useId);
    if (capture === undefined || capture.phase === "settled") return "revoked";
    const remaining = capture.expiresAt - (yield* Clock.currentTimeMillis);
    return yield* capture.target.awaitInvalidation.pipe(
      Effect.as("revoked" as const),
      Effect.timeoutOrElse({
        duration: Duration.millis(Math.max(0, remaining)),
        orElse: () => Effect.succeed("expired" as const),
      }),
    );
  });

  const fill: BrowserCredentialTargets["Service"]["fill"] = Effect.fn(
    "BrowserCredentialTargets.fill",
  )(function* (caller, input, consume) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const capture = find(caller, input.useId);
        if (capture === undefined) return yield* unavailable();
        if (
          capture.phase === "settled" &&
          capture.secretRef === input.secretRef &&
          capture.receipt !== undefined
        )
          return { ...capture.receipt, replayed: true };
        if (capture.phase !== "prepared")
          return yield* new BrowserCredentialError({ reason: "already_used" });
        if (capture.requestId === undefined) return yield* unavailable();
        capture.phase = "claimed";
        capture.secretRef = input.secretRef;
        let attempted = false;
        let sent = false;
        let outcome: BrowserCredentialReceipt["outcome"] = "refused";
        const operation = Effect.gen(function* () {
          yield* validate(capture);
          const sink: Sink = Effect.fn("BrowserCredentialTargets.send")(
            function* (value, approvalValid) {
              if (attempted) return yield* new BrowserCredentialError({ reason: "already_used" });
              yield* approvalValid;
              yield* validate(capture);
              if (attempted || capture.phase !== "claimed")
                return yield* new BrowserCredentialError({ reason: "already_used" });
              attempted = true;
              outcome = yield* capture.target.fill(
                value,
                approvalValid.pipe(Effect.andThen(validate(capture))),
                () => {
                  sent = true;
                  outcome = "uncertain";
                },
              );
            },
          );
          yield* consume(capture.binding, sink, () => outcome);
        }).pipe(
          Effect.raceFirst(
            capture.target.awaitInvalidation.pipe(
              Effect.andThen(Effect.fail(new BrowserCredentialError({ reason: "stale" }))),
            ),
          ),
        );
        const receipt = () =>
          ({ useId: input.useId, outcome, replayed: false }) satisfies BrowserCredentialReceipt;
        return yield* restore(operation).pipe(
          // Once the value was sent, any error, even a page that moved on, would make the agent ask
          // for it again. What is known of the outcome is the answer.
          Effect.catch((error) => (sent ? Effect.void : Effect.fail(error))),
          Effect.map(receipt),
          Effect.ensuring(
            Effect.gen(function* () {
              capture.receipt = receipt();
              capture.phase = "settled";
              yield* capture.target.close;
            }),
          ),
        );
      }),
    );
  });
  return BrowserCredentialTargets.of({
    register,
    prepare,
    bindRequest,
    cancel,
    validateRequest,
    awaitEnd,
    fill,
  });
});

export const layer = Layer.effect(
  BrowserCredentialTargets,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return yield* make(yield* environment.getEnvironmentId);
  }),
);
