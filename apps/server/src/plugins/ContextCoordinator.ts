import type { ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureContextInvocation,
  FeatureContextItems,
  FeatureContextItem,
  FeatureContextRequest,
  type FeatureContextServices,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { canonicalJson } from "./canonicalIdentity.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import {
  ProjectStorageObservation,
  unavailableProjectStorage,
} from "./FeatureProjectStorageStore.ts";
import {
  EvidenceChangeObservation,
  LinkedPullRequestObservation,
  unavailableEvidence,
} from "./FeatureEvidenceHost.ts";

export class ContextPreparationError extends Schema.TaggedError<
  ContextPreparationError,
  { readonly brand: unique symbol }
>()("ContextPreparationError", {
  reason: Schema.Literals(["unavailable", "invalid-source", "budget", "stale", "invalid-input"]),
  pluginId: Schema.optionalKey(Schema.String),
}) {}

class ContextCallbackError extends Schema.TaggedError<
  ContextCallbackError,
  { readonly brand: unique symbol }
>()("ContextCallbackError", { cause: Schema.Defect() }) {}

export interface ContextTurn extends Omit<FeatureContextRequest, "scope"> {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}
export interface ContextDeliveryInput {
  readonly turn: ContextTurn;
  /** Remaining UTF-8 bytes after the prompt and the host's own context. */
  readonly budgetBytes: number;
  /** Host database reads only: it runs inside the transaction that checks every cited source. */
  readonly isCurrent: Effect.Effect<boolean>;
  readonly onPrepared?: (deliveryId: string) => void;
}
export type ContextDeliveryFailure =
  | ContextPreparationError
  | ContextDeliveryStore.ContextDeliveryError;

export class ContextCoordinator extends Context.Service<
  ContextCoordinator,
  {
    readonly hasContributors: (phase: FeatureContextRequest["phase"]) => Effect.Effect<boolean>;
    /** Fails `already-delivered` or `uncertain` when this exact turn message already left the host. */
    readonly checkReplay: (turn: ContextTurn) => Effect.Effect<void, ContextDeliveryFailure>;
    /**
     * Collects, budgets and revalidates plugin context, then checks every cited source in one host
     * database snapshot before calling `send` once. Stale required context fails the turn; stale
     * optional context is omitted. The receipt settles from `send`'s exit.
     */
    readonly deliver: <A, E, R>(
      input: ContextDeliveryInput,
      send: (context: string) => Effect.Effect<A, E, R>,
      classifyFailure: (error: E) => "unsent" | "uncertain",
    ) => Effect.Effect<A, E | ContextDeliveryFailure, R>;
    /** A provider terminal dropped the accepted prompt; the receipt must not claim delivery. */
    readonly dropped: (deliveryId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/ContextCoordinator") {}

interface Collected {
  readonly registration: ContextRegistry.ContextRegistration;
  readonly items: ReadonlyArray<FeatureContextItem>;
  readonly reads: Map<string, ContextDeliveryStore.ContextSourceRevision>;
  readonly inconsistent: { value: boolean };
}

type Callback<Args extends ReadonlyArray<unknown>, A> = (
  ...args: Args
) => Effect.Effect<A, unknown, FeatureContextServices>;

const invoke = <Args extends ReadonlyArray<unknown>, A>(
  callback: Callback<Args, A>,
  ...args: Args
) =>
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote callbacks have an unknown failure ABI; normalize it at the host boundary.
  Effect.suspend(() => callback(...args)).pipe(
    Effect.mapError((cause) => new ContextCallbackError({ cause })),
  );

const decodeItems = Schema.decodeEffect(FeatureContextItems);
const decodeRequest = Schema.decodeEffect(FeatureContextRequest);
const isPreparationError = Schema.is(ContextPreparationError);
const encodeItem = Schema.encodeSync(Schema.fromJsonString(FeatureContextItem));
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const renderItem = (pluginId: string, contributorId: string, item: FeatureContextItem) =>
  `[Plugin context: ${pluginId}/${contributorId}/${item.localId}]\n${item.text}`;
const render = (entries: ReadonlyArray<Collected>) =>
  entries
    .flatMap(({ registration, items }) =>
      items.map((item) =>
        renderItem(registration.pluginId, registration.declaration.localId, item),
      ),
    )
    .join("\n\n");
const utf8 = new TextEncoder();
const byteLength = (value: string) => utf8.encode(value).byteLength;
// Bounds on plugin callbacks and the rendered result; a required source never waits forever.
const READY_TIMEOUT_MS = 30_000;
const CALLBACK_ALLOWANCE_MS = 3_000;
const MAX_CONTEXT_BYTES = 65_536;
const MAX_PLAN_BYTES = 262_144;

export const layer = Layer.effect(
  ContextCoordinator,
  Effect.gen(function* () {
    const registry = yield* ContextRegistry.ContextRegistry;
    const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    const hasContributorsFor = (phase: FeatureContextRequest["phase"]) =>
      registry.declarations().some(({ declaration }) => declaration.phases.includes(phase));
    const ready = registry.ready.pipe(
      Effect.timeoutOrElse({
        duration: READY_TIMEOUT_MS,
        orElse: () => Effect.fail(new ContextPreparationError({ reason: "unavailable" })),
      }),
    );

    const makeRequest = Effect.fn("ContextCoordinator.makeRequest")(function* (input: ContextTurn) {
      const { threadId, projectId, ...turn } = input;
      // Only a contributor reads the prompt, and the replay key omits it. Without one, the host's
      // own input limit governs and the plugin-facing cap must not reject the turn.
      const shown = hasContributorsFor(input.phase);
      const request = yield* decodeRequest({
        ...turn,
        text: shown ? input.text : "",
        scope: { environmentId, projectId, threadId },
      }).pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- Decode failures can quote the user's prompt.
        Effect.mapError(() => new ContextPreparationError({ reason: "invalid-input" })),
      );
      Object.freeze(request.scope);
      return Object.freeze(shown ? request : { ...request, text: input.text });
    });

    const call = Effect.fn("ContextCoordinator.call")(<A>(
      entry: Collected | Omit<Collected, "items">,
      request: FeatureContextRequest,
      effect: Effect.Effect<A, ContextCallbackError, FeatureContextServices>,
    ) => {
      const { registration, reads, inconsistent } = entry;
      const evidenceVersion = registration.evidenceVersion ?? "1";
      // The first read of a source is the revision the items came from. A later read that disagrees
      // means the contributor combined two states, so its entry is stale rather than re-fenced.
      const record = (source: ContextDeliveryStore.ContextSourceRevision) => {
        const key = ContextDeliveryStore.contextSourceKey(source);
        const recorded = reads.get(key);
        if (recorded === undefined) reads.set(key, source);
        else if (canonicalJson(recorded) !== canonicalJson(source)) inconsistent.value = true;
      };
      const recordScope = (revision: string) =>
        Effect.sync(() =>
          record({
            pluginId: registration.pluginId,
            scope: request.scope,
            evidenceVersion,
            revision,
          }),
        );
      const observe = <Value extends { readonly revision: string }, Error>(
        read: Effect.Effect<Value, Error>,
      ) => read.pipe(Effect.tap(({ revision }) => recordScope(revision)));
      const evidence = registration.evidence?.(request.scope) ?? unavailableEvidence("undeclared");
      const { readCheckoutIdentity, readWorkspaceWithRepositories } = evidence;
      const invocation = registration.invocation(request);
      return effect.pipe(
        Effect.provideService(FeatureContextInvocation, {
          ...invocation,
          readDomainSnapshot: (domainId) =>
            invocation.readDomainSnapshot(domainId).pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() =>
                  record({
                    pluginId: registration.pluginId,
                    domainId,
                    threadId: request.scope.threadId,
                    stateVersion: snapshot.stateVersion,
                    revision: snapshot.revision,
                    relations: snapshot.relations,
                  }),
                ),
              ),
            ),
        }),
        Effect.provideService(
          FeatureProjectStorage,
          registration.projectStorage ?? unavailableProjectStorage.reader,
        ),
        Effect.provideService(ProjectStorageObservation, { record }),
        Effect.provideService(
          FeatureServices,
          registration.services ?? {
            resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
          },
        ),
        Effect.provideService(FeatureServiceInvocation, {
          scope: Object.freeze({ type: "thread" as const, ...request.scope }),
          principal: Object.freeze({ runId: request.runId }),
          pluginId: registration.pluginId,
          consumerPluginId: registration.pluginId,
        }),
        Effect.provideService(
          FeatureEvidence,
          FeatureEvidence.of({
            ...evidence,
            readWorkspace: observe(evidence.readWorkspace),
            ...(readWorkspaceWithRepositories === undefined
              ? {}
              : { readWorkspaceWithRepositories: observe(readWorkspaceWithRepositories) }),
            query: Effect.fn("ContextCoordinator.query")((query) => observe(evidence.query(query))),
            readRecord: Effect.fn("ContextCoordinator.readRecord")((query) =>
              observe(evidence.readRecord(query)),
            ),
            ...(readCheckoutIdentity === undefined
              ? {}
              : {
                  readCheckoutIdentity: (revision: string) =>
                    readCheckoutIdentity(revision).pipe(Effect.tap(() => recordScope(revision))),
                }),
          }),
        ),
        // The host evidence binding reports linked PR and change-feed revisions through these.
        Effect.provideService(LinkedPullRequestObservation, {
          record: (source) => record({ ...source, pluginId: registration.pluginId }),
        }),
        Effect.provideService(EvidenceChangeObservation, {
          record: (source) =>
            record({ ...source, pluginId: registration.pluginId, evidenceVersion }),
        }),
        // No plugin scope outlives its callback, so no plugin work can overlap provider I/O.
        Effect.scoped,
        // Keep the caller's host services (including its SQL client) out of plugin callbacks.
        Effect.updateContext<never, never>(() => Context.empty()),
        Effect.raceFirst(
          Deferred.await(registration.closed).pipe(
            Effect.andThen(
              Effect.fail(
                new ContextPreparationError({
                  reason: "unavailable",
                  pluginId: registration.pluginId,
                }),
              ),
            ),
          ),
        ),
        Effect.timeoutOrElse({
          duration: Math.max(
            1,
            Math.floor(CALLBACK_ALLOWANCE_MS / Math.max(1, registry.declarations().length)),
          ),
          orElse: () =>
            Effect.fail(
              new ContextPreparationError({
                reason: "unavailable",
                pluginId: registration.pluginId,
              }),
            ),
        }),
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.interrupt;
          const error = Cause.findErrorOption(cause);
          return Effect.fail(
            Option.isSome(error) && isPreparationError(error.value)
              ? error.value
              : new ContextPreparationError({
                  reason: "invalid-source",
                  pluginId: registration.pluginId,
                }),
          );
        }),
      );
    });

    const selectItems = Effect.fn("ContextCoordinator.selectItems")(function* (
      collected: ReadonlyArray<Collected>,
      budgetBytes: number,
    ) {
      // Reserve required contributors first so an optional source cannot starve mandatory policy.
      const selected = new Map<Collected, ReadonlyArray<FeatureContextItem>>();
      let remaining = Math.min(MAX_CONTEXT_BYTES, Math.floor(budgetBytes));
      let remainingPlan = MAX_PLAN_BYTES - collected.length * 1024;
      for (const required of [true, false]) {
        for (const entry of collected) {
          const { registration } = entry;
          if ((registration.declaration.policy === "required") !== required) continue;
          const items: FeatureContextItem[] = [];
          let allowance = registration.declaration.maxTokens * 4;
          for (const item of entry.items) {
            // Separators and attribution count toward both allowances.
            const bytes =
              byteLength(
                renderItem(registration.pluginId, registration.declaration.localId, item),
              ) + 2;
            const planBytes = byteLength(encodeItem(item)) + 2;
            if (bytes > allowance || bytes > remaining || planBytes > remainingPlan) {
              if (required)
                return yield* new ContextPreparationError({
                  reason: "budget",
                  pluginId: registration.pluginId,
                });
              continue;
            }
            items.push(item);
            allowance -= bytes;
            remaining -= bytes;
            remainingPlan -= planBytes;
          }
          selected.set(entry, Object.freeze(items));
        }
      }
      return collected.map((entry) => ({ ...entry, items: selected.get(entry)! }));
    });

    const collect = Effect.fn("ContextCoordinator.collect")(function* (
      request: FeatureContextRequest,
    ) {
      const collected: Collected[] = [];
      for (const entry of registry.declarations()) {
        if (!entry.declaration.phases.includes(request.phase)) continue;
        const registration = registry.get(entry.pluginId, entry.declaration.localId);
        const contribution =
          registration === undefined || registration.releaseId !== entry.releaseId
            ? Effect.fail(
                new ContextPreparationError({ reason: "unavailable", pluginId: entry.pluginId }),
              )
            : Effect.gen(function* () {
                const state = {
                  registration,
                  reads: new Map<string, ContextDeliveryStore.ContextSourceRevision>(),
                  inconsistent: { value: false },
                };
                const items = yield* call(
                  state,
                  request,
                  invoke(
                    registration.implementation.collect.bind(registration.implementation),
                    request,
                  ),
                ).pipe(
                  Effect.flatMap(decodeItems),
                  Effect.mapError((error) =>
                    isPreparationError(error)
                      ? error
                      : new ContextPreparationError({
                          reason: "invalid-source",
                          pluginId: entry.pluginId,
                        }),
                  ),
                );
                if (new Set(items.map((item) => item.localId)).size !== items.length)
                  return yield* new ContextPreparationError({
                    reason: "invalid-source",
                    pluginId: entry.pluginId,
                  });
                return {
                  ...state,
                  items: Object.freeze(
                    items
                      .map((item) => Object.freeze({ ...item }))
                      .sort((a, b) => compareText(a.localId, b.localId)),
                  ),
                } satisfies Collected;
              });
        const result = yield* Effect.result(contribution);
        if (result._tag === "Success") {
          collected.push(result.success);
          continue;
        }
        if (entry.declaration.policy === "required") return yield* result.failure;
        yield* Effect.logWarning("Optional plugin context could not be prepared", {
          pluginId: entry.pluginId,
          contributorId: entry.declaration.localId,
        });
      }
      return collected;
    });

    const quietSettle = (
      deliveryId: string,
      status: Exclude<ContextDeliveryStore.DeliveryStatus, "pending">,
    ) =>
      deliveries.settle(deliveryId, status).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Plugin context delivery bookkeeping remains uncertain", {
            deliveryId,
          }),
        ),
      );

    const deliver = Effect.fn("ContextCoordinator.deliver")(
      <A, E, R>(
        input: ContextDeliveryInput,
        send: (context: string) => Effect.Effect<A, E, R>,
        classifyFailure: (error: E) => "unsent" | "uncertain",
      ): Effect.Effect<A, E | ContextDeliveryFailure, R> =>
        Effect.gen(function* () {
          yield* ready;
          if (!Number.isFinite(input.budgetBytes) || input.budgetBytes < 0)
            return yield* new ContextPreparationError({ reason: "invalid-input" });
          const request = yield* makeRequest(input.turn);
          // A disabled or empty catalog must not bypass a prior accepted or uncertain delivery.
          if (!hasContributorsFor(request.phase) && !(yield* deliveries.hasPrior(request)))
            return yield* send("");
          let valid = yield* selectItems(yield* collect(request), input.budgetBytes);
          // Each retry removes at least one optional contributor before writing a replacement receipt.
          while (true) {
            let dispatched = false;
            const outcome: Option.Option<A> = yield* Effect.acquireUseRelease(
              Effect.result(
                deliveries.begin(
                  request,
                  valid.map(({ registration, items }) => ({
                    pluginId: registration.pluginId,
                    releaseId: registration.releaseId,
                    generation: registration.generation,
                    contributorId: registration.declaration.localId,
                    contributorVersion: registration.declaration.version,
                    items,
                  })),
                ),
              ),
              (reservation) =>
                Effect.gen(function* () {
                  if (reservation._tag === "Failure") {
                    const { erased } = reservation.failure;
                    const remaining =
                      erased === undefined
                        ? valid
                        : valid.filter(
                            ({ registration }) =>
                              registration.declaration.policy !== "optional" ||
                              registration.pluginId !== erased.pluginId ||
                              registration.declaration.localId !== erased.erasedContributorId,
                          );
                    if (remaining.length === valid.length) return yield* reservation.failure;
                    valid = remaining;
                    return Option.none<A>();
                  }
                  input.onPrepared?.(reservation.success);
                  const admitted: Collected[] = [];
                  for (const entry of valid) {
                    const { registration } = entry;
                    const result = yield* call(
                      entry,
                      request,
                      invoke(
                        registration.implementation.revalidate.bind(registration.implementation),
                        request,
                        entry.items,
                      ),
                    ).pipe(Effect.result);
                    const fresh =
                      result._tag === "Success" &&
                      result.success === true &&
                      !entry.inconsistent.value &&
                      registration.isCurrent();
                    if (fresh) admitted.push(entry);
                    else if (registration.declaration.policy === "required")
                      return yield* new ContextPreparationError({
                        reason: "stale",
                        pluginId: registration.pluginId,
                      });
                  }
                  // One host database snapshot checks the turn target and every cited source after
                  // the last plugin callback. A link or thread change since collection lands here.
                  const changed = yield* deliveries
                    .checkSources(
                      admitted.flatMap(({ reads }) => [...reads.values()]),
                      input.isCurrent,
                      reservation.success,
                    )
                    .pipe(
                      Effect.mapError((error) =>
                        error.reason === "stale"
                          ? new ContextPreparationError({ reason: "stale" })
                          : error,
                      ),
                    );
                  // The store reports each changed source key once; any entry that read it is stale.
                  const changedKeys = new Set(
                    changed.flatMap((source) =>
                      "erasedContributorId" in source
                        ? []
                        : [ContextDeliveryStore.contextSourceKey(source)],
                    ),
                  );
                  const final = admitted.filter(
                    ({ registration, reads }) =>
                      registration.isCurrent() &&
                      ![...reads.keys()].some((key) => changedKeys.has(key)) &&
                      !changed.some(
                        (source) =>
                          "erasedContributorId" in source &&
                          source.pluginId === registration.pluginId &&
                          source.erasedContributorId === registration.declaration.localId,
                      ),
                  );
                  for (const entry of admitted) {
                    if (
                      !final.includes(entry) &&
                      entry.registration.declaration.policy === "required"
                    )
                      return yield* new ContextPreparationError({
                        reason: "stale",
                        pluginId: entry.registration.pluginId,
                      });
                  }
                  // The receipt must name exactly what is sent, so an omission writes a new one.
                  if (final.length !== valid.length) {
                    valid = final;
                    return Option.none<A>();
                  }
                  // No plugin work follows the final source check. Later edits belong to a later turn.
                  dispatched = true;
                  return Option.some(yield* send(render(valid)));
                }),
              (reservation, exit) => {
                if (reservation._tag === "Failure") return Effect.void;
                const deliveryId = reservation.success;
                if (!dispatched) return quietSettle(deliveryId, "unsent");
                if (Exit.isSuccess(exit)) return quietSettle(deliveryId, "accepted");
                const error = Cause.findErrorOption(exit.cause);
                return quietSettle(
                  deliveryId,
                  Option.isSome(error) && !Cause.hasInterrupts(exit.cause)
                    ? classifyFailure(error.value as E)
                    : "uncertain",
                );
              },
            );
            if (Option.isSome(outcome)) return outcome.value;
          }
        }),
    );

    return ContextCoordinator.of({
      // A catalog that never finished loading routes the turn through deliver, which fails closed.
      hasContributors: Effect.fn("ContextCoordinator.hasContributors")((phase) =>
        ready.pipe(
          Effect.map(() => hasContributorsFor(phase)),
          Effect.orElseSucceed(() => true),
        ),
      ),
      checkReplay: Effect.fn("ContextCoordinator.checkReplay")((turn) =>
        makeRequest(turn).pipe(Effect.flatMap(deliveries.assertReplayable)),
      ),
      deliver,
      dropped: Effect.fn("ContextCoordinator.dropped")((deliveryId) =>
        quietSettle(deliveryId, "dropped"),
      ),
    });
  }),
);
