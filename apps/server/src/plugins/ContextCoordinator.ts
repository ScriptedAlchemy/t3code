import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureContextInvocation,
  FeatureContextItems,
  FeatureContextRequest,
  FeatureContextItem,
  FeatureContextTransition,
  type FeatureContextCoverage,
} from "@t3tools/plugin-api/feature-context";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureServiceInvocation,
  FeatureServices,
  FeatureServiceError,
} from "@t3tools/plugin-api/feature-services";
import {
  unavailableProjectStorage,
  ProjectStorageObservation,
} from "./FeatureProjectStorageStore.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { canonicalJson } from "./DomainPlanner.ts";
import {
  EvidenceChangeObservation,
  LinkedPullRequestObservation,
  unavailableEvidence,
} from "./FeatureEvidenceHost.ts";

export class ContextPreparationError extends Schema.TaggedError<
  ContextPreparationError,
  { readonly brand: unique symbol }
>()("ContextPreparationError", {
  reason: Schema.Literals([
    "unavailable",
    "invalid-source",
    "budget",
    "stale",
    "deadline",
    "invalid-input",
  ]),
  pluginId: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

class ContextCallbackError extends Schema.TaggedError<
  ContextCallbackError,
  { readonly brand: unique symbol }
>()("ContextCallbackError", { cause: Schema.Defect() }) {}

const invoke = <Args extends ReadonlyArray<unknown>, A>(
  callback: (
    ...args: Args
  ) => Effect.Effect<
    A,
    unknown,
    | FeatureContextInvocation
    | FeatureEvidence
    | FeatureProjectStorage
    | FeatureServiceInvocation
    | FeatureServices
    | Scope.Scope
  >,
  ...args: Args
) =>
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Remote callbacks have an unknown failure ABI; normalize it immediately at the host boundary.
  Effect.suspend(() => callback(...args)).pipe(
    Effect.mapError((cause) => new ContextCallbackError({ cause })),
  );

export interface ContextTurn extends Omit<FeatureContextRequest, "scope"> {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}
export interface ContextDeliveryInput {
  readonly turn: ContextTurn;
  /** Remaining UTF-8 bytes after prompt and handoffs. A live allowance must use host database reads only. */
  readonly budgetBytes: number | Effect.Effect<number>;
  readonly isCurrent: Effect.Effect<boolean>;
  readonly onPrepared?: (deliveryId: string) => void;
}
export interface ContextTransitionInput {
  readonly turn: ContextTurn;
  readonly coverage: Effect.Effect<Omit<FeatureContextCoverage, "revision"> | undefined>;
  readonly budgetBytes: number;
  readonly isCurrent: Effect.Effect<boolean>;
  readonly isGenerationCurrent: () => boolean;
}
export interface ContextSessionTransition {
  readonly nativeThreadId: string;
  readonly summary: string;
  readonly coverage: FeatureContextCoverage;
  readonly pluginId: string;
  readonly contributorId: string;
  readonly releaseId: string;
  /** Host reads only; must run inside the transaction that persists the handoff. */
  readonly isCurrent: Effect.Effect<boolean>;
  /** Pure host lifetime check, including the policy, immediately before SQL COMMIT. */
  readonly isGenerationCurrent: () => boolean;
}
export type ContextDeliveryFailure =
  | ContextPreparationError
  | ContextDeliveryStore.ContextDeliveryError;

export class ContextCoordinator extends Context.Service<
  ContextCoordinator,
  {
    readonly hasSessionTransitions: Effect.Effect<boolean>;
    readonly prepareSessionTransition: (
      input: ContextTransitionInput,
    ) => Effect.Effect<Option.Option<ContextSessionTransition>, ContextPreparationError>;
    readonly checkReplay: (turn: ContextTurn) => Effect.Effect<void, ContextDeliveryFailure>;
    readonly hasContributors: (phase: FeatureContextRequest["phase"]) => Effect.Effect<boolean>;
    readonly deliver: <A, E, R>(
      input: ContextDeliveryInput,
      send: (context: string) => Effect.Effect<A, E, R>,
      classifyFailure: (error: E) => "unsent" | "uncertain",
    ) => Effect.Effect<A, E | ContextDeliveryFailure, R>;
    readonly dropped: (deliveryId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/ContextCoordinator") {}

interface Collected {
  readonly registration: ContextRegistry.ContextRegistration;
  readonly items: ReadonlyArray<FeatureContextItem>;
  readonly reads: Map<string, ContextDeliveryStore.ContextSourceRevision>;
  readonly inconsistent: { value: boolean };
}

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

export const layer = Layer.effect(
  ContextCoordinator,
  Effect.gen(function* () {
    const registry = yield* ContextRegistry.ContextRegistry;
    const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;
    const hasContributorsFor = (phase: FeatureContextRequest["phase"]) =>
      registry.declarations().some(({ declaration }) => declaration.phases.includes(phase));

    const makeRequest = Effect.fn("ContextCoordinator.makeRequest")(function* (input: ContextTurn) {
      const { threadId, projectId, ...turn } = input;
      // The prompt's size only matters to a plugin that will receive it. Without a contributor for
      // this phase nothing reads the text, and the replay key does not include it, so the host's
      // own input limit governs and the plugin-facing cap must not reject the turn.
      const shown = hasContributorsFor(input.phase);
      const request = yield* decodeRequest({
        ...turn,
        text: shown ? input.text : "",
        scope: { environmentId, projectId, threadId },
      }).pipe(
        Effect.mapError((cause) => new ContextPreparationError({ reason: "invalid-input", cause })),
      );
      Object.freeze(request.scope);
      return Object.freeze(shown ? request : { ...request, text: input.text });
    });

    const call = Effect.fn("ContextCoordinator.call")(<A>(
      registration: ContextRegistry.ContextRegistration,
      request: FeatureContextRequest,
      effect: Effect.Effect<
        A,
        ContextCallbackError,
        | FeatureContextInvocation
        | FeatureEvidence
        | FeatureProjectStorage
        | FeatureServiceInvocation
        | FeatureServices
        | Scope.Scope
      >,
      reads: Map<string, ContextDeliveryStore.ContextSourceRevision>,
      inconsistent: Collected["inconsistent"],
    ) => {
      let live = true;
      const evidence =
        registration.evidence?.(
          request.scope,
          Effect.sync(() => live && registration.isCurrent()),
        ) ?? unavailableEvidence("undeclared");
      const record = (source: ContextDeliveryStore.ContextSourceRevision) => {
        const key = ContextDeliveryStore.contextSourceKey(source);
        const recorded = reads.get(key);
        if (recorded === undefined) reads.set(key, source);
        else if (recorded.revision !== source.revision) inconsistent.value = true;
      };
      const recordScopeRevision = (revision: string) =>
        Effect.sync(() => {
          record({
            pluginId: registration.pluginId,
            scope: request.scope,
            evidenceVersion: registration.evidenceVersion ?? "1",
            revision,
          });
        });
      const observe = <Value extends { readonly revision: string }, Error>(
        read: Effect.Effect<Value, Error>,
      ) => read.pipe(Effect.tap(({ revision }) => recordScopeRevision(revision)));
      const readCheckoutIdentity = evidence.readCheckoutIdentity?.bind(evidence);
      const invocation = registration.invocation(request);
      // A contributor cannot hide changes to host-owned snapshots behind another slow contributor.
      // The first read of a domain is the revision its items were built from; a later read that
      // disagrees means the contributor saw two states, so the entry is stale rather than re-fenced.
      const bound = {
        ...invocation,
        readDomainSnapshot: (domainId: string) =>
          invocation.readDomainSnapshot(domainId).pipe(
            Effect.tap((snapshot) =>
              Effect.sync(() => {
                const source: ContextDeliveryStore.ContextSourceRevision = {
                  pluginId: registration.pluginId,
                  domainId,
                  threadId: request.scope.threadId,
                  revision: snapshot.revision,
                  stateVersion: snapshot.stateVersion,
                  relations: snapshot.relations,
                };
                const key = ContextDeliveryStore.contextSourceKey(source);
                const recorded = reads.get(key);
                if (recorded === undefined) reads.set(key, source);
                else if (
                  !("domainId" in recorded) ||
                  recorded.revision !== source.revision ||
                  recorded.stateVersion !== source.stateVersion ||
                  canonicalJson(recorded.relations) !== canonicalJson(source.relations)
                )
                  inconsistent.value = true;
              }),
            ),
          ),
      };
      return effect.pipe(
        Effect.provideService(FeatureContextInvocation, bound),
        Effect.provideService(FeatureEvidence, {
          ...evidence,
          readWorkspace: observe(evidence.readWorkspace),
          query: (query) => observe(evidence.query(query)),
          readRecord: (query) => observe(evidence.readRecord(query)),
          ...(readCheckoutIdentity === undefined
            ? {}
            : {
                readCheckoutIdentity: (revision: string) =>
                  readCheckoutIdentity(revision).pipe(
                    Effect.tap(() => recordScopeRevision(revision)),
                  ),
              }),
        }),
        Effect.provideService(LinkedPullRequestObservation, {
          record: (source) => record({ ...source, pluginId: registration.pluginId }),
        }),
        Effect.provideService(EvidenceChangeObservation, {
          record: (source) =>
            record({
              ...source,
              pluginId: registration.pluginId,
              evidenceVersion: registration.evidenceVersion ?? "1",
            }),
        }),
        Effect.provideService(ProjectStorageObservation, { record }),
        Effect.provideService(
          FeatureProjectStorage,
          registration.projectStorage ?? unavailableProjectStorage.reader,
        ),
        Effect.provideService(
          FeatureServices,
          registration.services ?? {
            resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
          },
        ),
        Effect.provideService(FeatureServiceInvocation, {
          scope: { type: "thread", ...request.scope },
          principal: { runId: request.runId },
          pluginId: registration.pluginId,
          consumerPluginId: registration.pluginId,
        }),
        Effect.scoped,
        Effect.ensuring(
          Effect.sync(() => {
            live = false;
          }),
        ),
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
        // Divide a bounded preparation allowance across the selected catalog. Optional timeouts stay optional.
        Effect.timeoutOrElse({
          duration: Math.max(
            1,
            Math.min(5_000, Math.floor(3_000 / Math.max(1, registry.declarations().length))),
          ),
          orElse: () =>
            Effect.fail(
              new ContextPreparationError({ reason: "deadline", pluginId: registration.pluginId }),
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
      if (!Number.isFinite(budgetBytes) || budgetBytes < 0)
        return yield* new ContextPreparationError({ reason: "invalid-input" });
      // Reserve required contributors first so an optional source cannot starve mandatory policy.
      const selected = new Map<Collected, ReadonlyArray<FeatureContextItem>>();
      let remaining = Math.min(65_536, Math.floor(budgetBytes));
      let remainingPlanBytes = 262_144 - collected.length * 1024;
      for (const required of [true, false]) {
        for (const entry of collected) {
          if ((entry.registration.declaration.policy === "required") !== required) continue;
          const items: FeatureContextItem[] = [];
          let allowance = entry.registration.declaration.maxTokens * 4;
          for (const item of entry.items) {
            // Include separators and attribution in both per-contributor and global accounting.
            const bytes =
              byteLength(
                renderItem(
                  entry.registration.pluginId,
                  entry.registration.declaration.localId,
                  item,
                ),
              ) + 2;
            const planBytes = byteLength(encodeItem(item)) + 2;
            if (bytes > allowance || bytes > remaining || planBytes > remainingPlanBytes) {
              if (required)
                return yield* new ContextPreparationError({
                  reason: "budget",
                  pluginId: entry.registration.pluginId,
                });
              continue;
            }
            items.push(item);
            remainingPlanBytes -= planBytes;
            allowance -= bytes;
            remaining -= bytes;
          }
          selected.set(entry, Object.freeze(items));
        }
      }
      return selected;
    });

    const prepare = Effect.fn("ContextCoordinator.prepare")(function* (
      input: ContextDeliveryInput,
    ) {
      yield* registry.ready.pipe(
        Effect.timeoutOrElse({
          duration: 30_000,
          orElse: () => Effect.fail(new ContextPreparationError({ reason: "deadline" })),
        }),
      );
      if (
        typeof input.budgetBytes === "number" &&
        (!Number.isFinite(input.budgetBytes) || input.budgetBytes < 0)
      )
        return yield* new ContextPreparationError({ reason: "invalid-input" });
      const request = yield* makeRequest(input.turn);
      const collected: Collected[] = [];
      for (const entry of registry.declarations()) {
        if (!entry.declaration.phases.includes(request.phase)) continue;
        const registration = registry.get(entry.pluginId, entry.declaration.localId);
        const reads = new Map<string, ContextDeliveryStore.ContextSourceRevision>();
        const inconsistent: Collected["inconsistent"] = { value: false };
        const contribution =
          registration === undefined || registration.releaseId !== entry.releaseId
            ? Effect.fail(
                new ContextPreparationError({ reason: "unavailable", pluginId: entry.pluginId }),
              )
            : call(
                registration,
                request,
                invoke(
                  registration.implementation.collect.bind(registration.implementation),
                  request,
                ),
                reads,
                inconsistent,
              ).pipe(
                Effect.flatMap(decodeItems),
                Effect.flatMap((items) =>
                  Effect.try({
                    try: () => {
                      const ids = new Set<string>();
                      for (const item of items) {
                        if (ids.has(item.localId)) throw new Error("Duplicate context item.");
                        ids.add(item.localId);
                      }
                      return Object.freeze(
                        items
                          .map((item) => Object.freeze({ ...item }))
                          .sort((a, b) => compareText(a.localId, b.localId)),
                      );
                    },
                    catch: () =>
                      new ContextPreparationError({
                        reason: "invalid-source",
                        pluginId: entry.pluginId,
                      }),
                  }),
                ),
                Effect.map((items) => ({ registration, items, reads, inconsistent })),
              );
        const result = yield* Effect.result(contribution);
        if (result._tag === "Failure") {
          if (entry.declaration.policy === "required")
            return yield* new ContextPreparationError({
              reason: "unavailable",
              pluginId: entry.pluginId,
            });
          yield* Effect.logWarning("Optional plugin context could not be prepared", {
            pluginId: entry.pluginId,
            contributorId: entry.declaration.localId,
          });
        } else collected.push(result.success);
      }
      const budget =
        typeof input.budgetBytes === "number"
          ? Effect.succeed(input.budgetBytes)
          : input.budgetBytes;
      const limit = collected.some((entry) => entry.items.length > 0) ? yield* budget : 0;
      const selected = yield* selectItems(collected, limit);
      const valid: Collected[] = [];
      for (const entry of collected) {
        const items = selected.get(entry)!;
        const { registration } = entry;
        const result = yield* call(
          registration,
          request,
          invoke(
            registration.implementation.revalidate.bind(registration.implementation),
            request,
            items,
          ),
          entry.reads,
          entry.inconsistent,
        ).pipe(Effect.result);
        if (
          result._tag === "Failure" ||
          result.success !== true ||
          entry.inconsistent.value ||
          !registration.isCurrent()
        ) {
          if (registration.declaration.policy === "required")
            return yield* new ContextPreparationError({
              reason: "stale",
              pluginId: registration.pluginId,
            });
          continue;
        }
        valid.push({ ...entry, items });
      }
      if (!(yield* input.isCurrent)) return yield* new ContextPreparationError({ reason: "stale" });
      return { request, valid, budget, limit };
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

    const prepareSessionTransition = Effect.fn("ContextCoordinator.prepareSessionTransition")(
      function* (input: ContextTransitionInput) {
        yield* registry.ready;
        const nativeThreadId = input.turn.nativeThreadId;
        if (input.turn.phase !== "start" || nativeThreadId === undefined)
          return Option.none<ContextSessionTransition>();
        const request = yield* makeRequest(input.turn);
        let selected: ContextSessionTransition | undefined;
        for (const entry of registry.declarations()) {
          if (entry.declaration.sessionTransition === undefined) continue;
          const registration = registry.get(entry.pluginId, entry.declaration.localId);
          const prepare = Effect.gen(function* () {
            if (
              registration?.implementation.transition === undefined ||
              registration.releaseId !== entry.releaseId
            )
              return yield* new ContextPreparationError({
                reason: "unavailable",
                pluginId: entry.pluginId,
              });
            const evidence =
              registration.evidence?.(request.scope, Effect.sync(registration.isCurrent)) ??
              unavailableEvidence("undeclared");
            const workspace = yield* evidence.readWorkspace.pipe(
              Effect.tapError((error) =>
                Effect.logDebug("Context transition workspace unavailable", {
                  reason: error.reason,
                }),
              ),
              Effect.mapError(
                () =>
                  new ContextPreparationError({ reason: "unavailable", pluginId: entry.pluginId }),
              ),
            );
            const range = yield* input.coverage;
            if (range === undefined) return undefined;
            const coverage = Object.freeze({ ...range, revision: workspace.revision });
            const maxSummaryBytes = Math.min(65_536, Math.floor(input.budgetBytes));
            if (maxSummaryBytes <= 0) return undefined;
            const reads = new Map<string, ContextDeliveryStore.ContextSourceRevision>();
            const workspaceSource = {
              pluginId: registration.pluginId,
              evidenceVersion: registration.evidenceVersion ?? "1",
              scope: request.scope,
              revision: workspace.revision,
            };
            reads.set(ContextDeliveryStore.contextSourceKey(workspaceSource), workspaceSource);
            const inconsistent: Collected["inconsistent"] = { value: false };
            const proposal = yield* call(
              registration,
              request,
              invoke(
                registration.implementation.transition.bind(registration.implementation),
                Object.freeze({ turn: request, coverage, maxSummaryBytes }),
              ),
              reads,
              inconsistent,
            ).pipe(
              Effect.flatMap(Schema.decodeEffect(FeatureContextTransition)),
              Effect.tapError((error) =>
                Effect.logDebug("Context transition proposal failed", { errorType: error._tag }),
              ),
              Effect.mapError(
                () =>
                  new ContextPreparationError({
                    reason: "invalid-source",
                    pluginId: entry.pluginId,
                  }),
              ),
            );
            if (proposal.action === "continue") return undefined;
            if (
              canonicalJson(proposal.coverage) !== canonicalJson(coverage) ||
              byteLength(proposal.summary) > maxSummaryBytes ||
              inconsistent.value
            )
              return yield* new ContextPreparationError({
                reason: "invalid-source",
                pluginId: entry.pluginId,
              });
            const isGenerationCurrent = () =>
              registration.isCurrent() && input.isGenerationCurrent();
            const isCurrent = Effect.gen(function* () {
              if (!isGenerationCurrent() || !(yield* input.isCurrent)) return false;
              const sources = yield* deliveries
                .checkSources([...reads.values()], input.isCurrent)
                .pipe(Effect.result);
              return (
                sources._tag === "Success" && sources.success.length === 0 && isGenerationCurrent()
              );
            });
            if (!(yield* isCurrent))
              return yield* new ContextPreparationError({
                reason: "stale",
                pluginId: entry.pluginId,
              });
            return Object.freeze({
              summary: proposal.summary,
              nativeThreadId,
              coverage,
              pluginId: registration.pluginId,
              releaseId: registration.releaseId,
              contributorId: registration.declaration.localId,
              isCurrent,
              isGenerationCurrent,
            });
          });
          const result = yield* Effect.result(prepare);
          if (result._tag === "Failure") {
            if (entry.declaration.policy === "required") return yield* result.failure;
            continue;
          }
          if (result.success === undefined) continue;
          if (selected !== undefined)
            return yield* new ContextPreparationError({ reason: "invalid-source" });
          selected = result.success;
        }
        return Option.fromUndefinedOr(selected);
      },
    );

    return ContextCoordinator.of({
      hasSessionTransitions: registry.ready.pipe(
        Effect.map(() =>
          registry
            .declarations()
            .some(({ declaration }) => declaration.sessionTransition !== undefined),
        ),
      ),
      prepareSessionTransition,
      checkReplay: Effect.fn("ContextCoordinator.checkReplay")((turn) =>
        makeRequest(turn).pipe(Effect.flatMap(deliveries.assertReplayable)),
      ),
      hasContributors: Effect.fn("ContextCoordinator.hasContributors")((phase) =>
        registry.ready.pipe(Effect.map(() => hasContributorsFor(phase))),
      ),
      deliver: Effect.fn("ContextCoordinator.deliver")(
        <A, E, R>(
          input: ContextDeliveryInput,
          send: (context: string) => Effect.Effect<A, E, R>,
          classifyFailure: (error: E) => "unsent" | "uncertain",
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const prepared = yield* prepare(input);
              // A disabled/empty source must not bypass a prior accepted or uncertain delivery.
              if (
                !hasContributorsFor(prepared.request.phase) &&
                !(yield* deliveries.hasPrior(prepared.request))
              )
                return yield* send("");
              let valid = prepared.valid;
              // Each retry removes at least one optional item or contributor before writing a replacement receipt.
              while (true) {
                let dispatched = false;
                const outcome = yield* Effect.acquireUseRelease(
                  Effect.result(
                    deliveries.begin(
                      prepared.request,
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
                        if (!erased) return yield* reservation.failure;
                        const remaining = valid.filter(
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
                        const { registration, items, reads, inconsistent } = entry;
                        const result = yield* call(
                          registration,
                          prepared.request,
                          invoke(
                            registration.implementation.revalidate.bind(
                              registration.implementation,
                            ),
                            prepared.request,
                            items,
                          ),
                          reads,
                          inconsistent,
                        ).pipe(Effect.result);
                        if (
                          result._tag === "Failure" ||
                          result.success !== true ||
                          inconsistent.value ||
                          !registration.isCurrent()
                        ) {
                          if (registration.declaration.policy === "required")
                            return yield* new ContextPreparationError({
                              reason: "stale",
                              pluginId: registration.pluginId,
                            });
                        } else admitted.push(entry);
                      }
                      // One SQLite snapshot checks the host target and every persisted source after all plugin callbacks.
                      let available = prepared.limit;
                      const target = Effect.gen(function* () {
                        if (!(yield* input.isCurrent)) return false;
                        if (
                          typeof input.budgetBytes !== "number" &&
                          admitted.some((entry) => entry.items.length > 0)
                        )
                          available = yield* prepared.budget;
                        return Number.isFinite(available) && available >= 0;
                      });
                      const changed = yield* deliveries
                        .checkSources(
                          admitted.flatMap(({ reads }) => [...reads.values()]),
                          target,
                          reservation.success,
                        )
                        .pipe(
                          Effect.mapError((error) =>
                            error.reason === "stale"
                              ? new ContextPreparationError({ reason: "stale" })
                              : error,
                          ),
                        );
                      const final = admitted.filter(
                        (entry) =>
                          entry.registration.isCurrent() &&
                          !entry.inconsistent.value &&
                          !changed.some((source) => {
                            if ("erasedContributorId" in source)
                              return (
                                source.pluginId === entry.registration.pluginId &&
                                source.erasedContributorId ===
                                  entry.registration.declaration.localId
                              );
                            const read = entry.reads.get(
                              ContextDeliveryStore.contextSourceKey(source),
                            );
                            return (
                              read !== undefined && canonicalJson(read) === canonicalJson(source)
                            );
                          }),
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
                      if (available < prepared.limit) {
                        const selected = yield* selectItems(final, available);
                        if (
                          final.some((entry) => entry.items.length !== selected.get(entry)!.length)
                        ) {
                          valid = final.map((entry) => ({ ...entry, items: selected.get(entry)! }));
                          return Option.none<A>();
                        }
                      }
                      if (final.length !== valid.length) {
                        valid = final;
                        return Option.none<A>();
                      }
                      // No plugin work follows the final source fence. Later source edits belong to a later turn.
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
          ),
      ),
      dropped: Effect.fn("ContextCoordinator.dropped")((deliveryId) =>
        quietSettle(deliveryId, "dropped"),
      ),
    });
  }),
);
