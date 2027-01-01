import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginOperationJson } from "@t3tools/contracts/plugins";
import {
  type FeatureContextCoverage,
  FeatureContextHandoffSummaries,
  FeatureContextTransition,
  FeatureContextInvocation,
  FeatureContextItems,
  FeatureContextItem,
  FeatureContextRequest,
  FeatureContextReadError,
  type FeatureContextServices,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence, FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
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
import type {
  MissingHandoffSummary,
  PluginHandoffSummary,
} from "../orchestration-v2/ContextHandoffDelivery.ts";
import { evidenceRevision } from "../persistence/OrchestrationEventStore.ts";
import { canonicalJson } from "./canonicalIdentity.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import { hostTracingContext } from "./FeatureServiceBindings.ts";
import {
  leaveOnInterrupt,
  ProjectStorageObservation,
  unavailableProjectStorage,
} from "./FeatureProjectStorageStore.ts";
import {
  EvidenceChangeObservation,
  LinkedPullRequestObservation,
  unavailableEvidence,
  unavailableProjectEvidence,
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
  /** Remaining UTF-8 bytes after prompt and handoffs. Live budgets use host database reads only. */
  readonly budgetBytes: number | Effect.Effect<number>;
  /** Host database reads only: it runs inside the transaction that checks every cited source. */
  readonly isCurrent: Effect.Effect<boolean>;
  readonly transitionCurrent?: () => boolean;
  readonly onPrepared?: (deliveryId: string) => void;
}
interface ContextTransitionInput {
  readonly turn: ContextTurn;
  readonly budgetBytes: number;
  readonly coverage: Effect.Effect<Omit<FeatureContextCoverage, "revision"> | undefined>;
}

export interface ContextSessionTransition {
  readonly summary: string;
  readonly coverage: FeatureContextCoverage;
  readonly pluginId: string;
  readonly contributorId: string;
  readonly releaseId: string;
  readonly isGenerationCurrent: () => boolean;
  /** Only advance past the host's own guarded handoff and run writes. */
  readonly isCurrent: (committedSequence?: number) => Effect.Effect<boolean>;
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
    /** Whether an enabled plugin declares handoff summaries, even if it is not running. */
    readonly hasHandoffSummaries: Effect.Effect<boolean>;
    /**
     * Asks each declaring plugin to summarize history that a handoff cannot carry in full. Never
     * fails: a plugin that is not running, fails or cites something else is reported as missing.
     * Plugins answer one after another, so check each offer's `isCurrent` again before sending it.
     */
    readonly summarizeHandoff: (input: {
      readonly turn: ContextTurn;
      readonly threadIds: ReadonlySet<ThreadId>;
      readonly itemIds: ReadonlySet<string>;
      /** Plugins whose sources already changed during this turn. Reported missing, not asked. */
      readonly stalePluginIds: ReadonlySet<string>;
      /** Asks only these plugins. Every declaring plugin when omitted. */
      readonly pluginIds?: ReadonlySet<string>;
    }) => Effect.Effect<ReadonlyArray<PluginHandoffSummary | MissingHandoffSummary>>;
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
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const decodeHandoffSummaries = Schema.decodeEffect(FeatureContextHandoffSummaries);
const isPreparationError = Schema.is(ContextPreparationError);
const encodeItem = Schema.encodeSync(Schema.fromJsonString(FeatureContextItem));
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** How one plugin's context item reads in the prompt. The evals import it to show a model the same. */
export const renderContextItem = (
  pluginId: string,
  contributorId: string,
  item: Pick<FeatureContextItem, "localId" | "text">,
) => `[Plugin context: ${pluginId}/${contributorId}/${item.localId}]\n${item.text}`;
const render = (entries: ReadonlyArray<Collected>) =>
  entries
    .flatMap(({ registration, items }) =>
      items.map((item) =>
        renderContextItem(registration.pluginId, registration.declaration.localId, item),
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

    // Callbacks that ignored their time limit and still run, at most one of each kind per thread.
    const overdue = new Set<string>();
    const call = Effect.fn("ContextCoordinator.call")(function* <A>(
      kind: "collect" | "revalidate" | "summarizeHandoff" | "transition",
      entry: Collected | Omit<Collected, "items">,
      request: FeatureContextRequest,
      effect: Effect.Effect<A, ContextCallbackError, FeatureContextServices>,
    ) {
      const { registration, reads, inconsistent } = entry;
      const { pluginId, generation, declaration } = registration;
      const callKey = [
        kind,
        pluginId,
        generation,
        declaration.localId,
        request.scope.threadId,
      ].join("\0");
      if (overdue.has(callKey))
        return yield* new ContextPreparationError({ reason: "unavailable", pluginId });
      const evidenceVersion = registration.evidenceVersion ?? "1";
      // The first read of a source is the revision the items came from. A later read that disagrees
      // means the contributor combined two states, so its entry is stale rather than re-fenced.
      const record = (source: ContextDeliveryStore.ContextSourceRevision) => {
        const key = ContextDeliveryStore.contextSourceKey(source);
        const recorded = reads.get(key);
        if (recorded === undefined) reads.set(key, source);
        else if (canonicalJson(recorded) !== canonicalJson(source)) inconsistent.value = true;
      };
      const sourceOf = (scope: FeatureContextRequest["scope"]) => ({
        pluginId: registration.pluginId,
        scope,
        evidenceVersion,
        ...(scope.threadId !== request.scope.threadId && { projectThread: true as const }),
      });
      /** Every read of a thread's evidence fences the delivery on that thread's revision. */
      const observeEvidence = (
        evidence: FeatureEvidence["Service"],
        scope: FeatureContextRequest["scope"],
      ) => {
        const recordScope = (revision: string) =>
          Effect.sync(() => record({ ...sourceOf(scope), revision }));
        const observe = <Value extends { readonly revision: string }, Error>(
          read: Effect.Effect<Value, Error>,
        ) => read.pipe(Effect.tap(({ revision }) => recordScope(revision)));
        const {
          readCheckoutIdentity,
          readLatestCompaction,
          readRecords,
          readWorkspaceWithRepositories,
        } = evidence;
        return FeatureEvidence.of({
          ...evidence,
          readWorkspace: observe(evidence.readWorkspace),
          ...(readWorkspaceWithRepositories === undefined
            ? {}
            : { readWorkspaceWithRepositories: observe(readWorkspaceWithRepositories) }),
          query: Effect.fn("ContextCoordinator.query")((query) => observe(evidence.query(query))),
          readRecord: Effect.fn("ContextCoordinator.readRecord")((query) =>
            observe(evidence.readRecord(query)),
          ),
          ...(readLatestCompaction === undefined
            ? {}
            : {
                readLatestCompaction: Effect.fn("ContextCoordinator.readLatestCompaction")(
                  (query) => observe(readLatestCompaction(query)),
                ),
              }),
          ...(readRecords === undefined
            ? {}
            : {
                readRecords: Effect.fn("ContextCoordinator.readRecords")((query) =>
                  observe(readRecords(query)),
                ),
              }),
          ...(readCheckoutIdentity === undefined
            ? {}
            : {
                readCheckoutIdentity: (revision: string) =>
                  readCheckoutIdentity(revision).pipe(Effect.tap(() => recordScope(revision))),
              }),
        });
      };
      const boundEvidence = registration.evidence?.(request.scope);
      const evidence = observeEvidence(
        boundEvidence ?? unavailableEvidence("undeclared"),
        request.scope,
      );
      const { readWorkspace } = evidence;
      const boundProjectEvidence = registration.projectEvidence?.(request.scope.projectId);
      const projectEvidence =
        boundProjectEvidence === undefined
          ? unavailableProjectEvidence("undeclared")
          : FeatureProjectEvidence.of({
              ...boundProjectEvidence,
              thread: Effect.fn("ContextCoordinator.projectThread")((threadId) =>
                boundProjectEvidence
                  .thread(threadId)
                  .pipe(
                    Effect.map((evidence) =>
                      observeEvidence(evidence, { ...request.scope, threadId }),
                    ),
                  ),
              ),
            });
      const { projectWorker } = registration;
      let open = true;
      let queryProjectWorker: FeatureContextInvocation["Service"]["queryProjectWorker"];
      if (projectWorker !== undefined && boundEvidence !== undefined) {
        const { query, checkouts } = projectWorker;
        const hostContext = yield* Effect.context<never>();
        const unavailable = () => new FeatureContextReadError({ reason: "unavailable" });
        const verifyWorkspace = Effect.gen(function* () {
          if (!open || !registration.isCurrent()) return yield* unavailable();
          const workspace = yield* readWorkspace;
          if (
            !open ||
            !registration.isCurrent() ||
            workspace.projectArchived ||
            workspace.threadArchived ||
            workspace.projectDeleted ||
            workspace.threadDeleted ||
            canonicalJson(workspace.scope) !== canonicalJson(request.scope)
          )
            return yield* unavailable();
          return workspace;
        });
        queryProjectWorker = Effect.fn("ContextCoordinator.queryProjectWorker")(
          function* (workerId: string, resourceId: string, input: typeof PluginOperationJson.Type) {
            const value = yield* decodeJson(input);
            const workspace = yield* verifyWorkspace;
            const checkout = yield* checkouts.capture(
              workspace.worktreePath ?? workspace.workspaceRoot,
            );
            if (!open || !registration.isCurrent()) return yield* unavailable();
            const verify = Effect.gen(function* () {
              yield* checkouts.verify(checkout);
              const latest = yield* verifyWorkspace;
              if (
                workspace.revision !== latest.revision ||
                workspace.workspaceRoot !== latest.workspaceRoot ||
                workspace.worktreePath !== latest.worktreePath ||
                workspace.cwd !== latest.cwd
              )
                return yield* unavailable();
            });
            const result = yield* query(
              request.scope.projectId,
              workspace.worktreePath,
              workerId,
              resourceId,
              value,
              undefined,
              verify,
            );
            yield* verify;
            return yield* decodeJson(result);
          },
          Effect.updateContext<never, never>(() => hostContext),
          Effect.mapError(unavailable),
        );
      }
      const invocation = registration.invocation(request);
      return yield* effect.pipe(
        Effect.provideService(FeatureContextInvocation, {
          ...invocation,
          ...(queryProjectWorker && { queryProjectWorker }),
          readNativeSession: invocation.readNativeSession.pipe(
            Effect.tap((session) =>
              Effect.sync(() =>
                record({
                  pluginId: registration.pluginId,
                  nativeSession: { ...session },
                }),
              ),
            ),
          ),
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
        Effect.provideService(FeatureEvidence, evidence),
        Effect.provideService(FeatureProjectEvidence, projectEvidence),
        // The host evidence binding reports linked PR and change-feed revisions through these.
        Effect.provideService(LinkedPullRequestObservation, {
          record: (source) => record({ ...source, pluginId: registration.pluginId }),
        }),
        Effect.provideService(EvidenceChangeObservation, {
          record: (source) => record({ ...sourceOf(source.scope), revision: source.revision }),
        }),
        // No plugin scope outlives its callback, so its work cannot overlap provider I/O unless it
        // refuses to be interrupted.
        Effect.scoped,
        // Keep the caller's host services (including its SQL client) out of plugin callbacks.
        Effect.updateContext<never, never>(hostTracingContext),
        (work) =>
          leaveOnInterrupt(work, (fiber) =>
            Effect.sync(() => {
              overdue.add(callKey);
              fiber.addObserver(() => overdue.delete(callKey));
            }),
          ),
        Effect.ensuring(
          Effect.sync(() => {
            open = false;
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
        // Cancelling the turn never reaches this handler, so an interrupt here is the plugin's own.
        Effect.catchCause((cause) => {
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
                renderContextItem(registration.pluginId, registration.declaration.localId, item),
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
      // The turn still needs its replay fence when it carries no context.
      // Only required policies can own a receipt without contributing items.
      return collected.flatMap((entry) => {
        const items = selected.get(entry)!;
        return items.length || entry.registration.declaration.policy === "required"
          ? [{ ...entry, items }]
          : [];
      });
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
                  "collect",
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
          if (
            typeof input.budgetBytes === "number" &&
            (!Number.isFinite(input.budgetBytes) || input.budgetBytes < 0)
          )
            return yield* new ContextPreparationError({ reason: "invalid-input" });
          const request = yield* makeRequest(input.turn);
          // A disabled or empty catalog must not bypass a prior accepted or uncertain delivery.
          if (input.transitionCurrent && !input.transitionCurrent())
            return yield* new ContextPreparationError({ reason: "stale" });
          if (
            !input.transitionCurrent &&
            !hasContributorsFor(request.phase) &&
            !(yield* deliveries.hasPrior(request))
          )
            return yield* send("");
          yield* deliveries.assertReplayable(request);
          const collected = yield* collect(request);
          const budget =
            typeof input.budgetBytes === "number"
              ? Effect.succeed(input.budgetBytes)
              : input.budgetBytes;
          const limit = collected.some(({ items }) => items.length > 0) ? yield* budget : 0;
          if (!Number.isFinite(limit) || limit < 0)
            return yield* new ContextPreparationError({ reason: "invalid-input" });
          let valid = yield* selectItems(collected, limit);
          // Each retry removes at least one optional item or contributor from the receipt.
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
                      "revalidate",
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
                  let available = limit;
                  const needsBudget =
                    typeof input.budgetBytes !== "number" &&
                    admitted.some(({ items }) => items.length > 0);
                  // The two currency checks share one database snapshot. Read usage once per reservation.
                  const recheckBudget = yield* Effect.cached(
                    Effect.gen(function* () {
                      if (!needsBudget) return true;
                      const current = yield* budget;
                      if (!Number.isFinite(current) || current < 0) return false;
                      available = Math.min(limit, current);
                      return true;
                    }),
                  );
                  const target = input.isCurrent.pipe(
                    Effect.flatMap((current) => (current ? recheckBudget : Effect.succeed(false))),
                  );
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
                  const selected = available < limit ? yield* selectItems(final, available) : final;
                  if (
                    selected.length !== valid.length ||
                    selected.some(({ items }, index) => items.length !== valid[index]!.items.length)
                  ) {
                    valid = selected;
                    return Option.none<A>();
                  }
                  // No plugin work follows the final source check. Later edits belong to a later turn.
                  if (input.transitionCurrent && !input.transitionCurrent())
                    return yield* new ContextPreparationError({ reason: "stale" });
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

    const prepareSessionTransition = Effect.fn("ContextCoordinator.prepareSessionTransition")(
      function* (input: ContextTransitionInput) {
        yield* ready;
        if (
          input.turn.phase !== "start" ||
          !input.turn.nativeThreadId ||
          !Number.isFinite(input.budgetBytes) ||
          input.budgetBytes < 1
        )
          return Option.none<ContextSessionTransition>();
        const request = yield* makeRequest(input.turn);
        const range = yield* input.coverage;
        if (!range || range.fromRunOrdinal < 1 || range.throughRunOrdinal < range.fromRunOrdinal)
          return Option.none<ContextSessionTransition>();
        let selected: ContextSessionTransition | undefined;
        for (const entry of registry.declarations()) {
          if (
            entry.declaration.sessionTransition !== "1" ||
            !entry.declaration.phases.includes("start")
          )
            continue;
          const { pluginId, releaseId, declaration } = entry;
          const registration = registry.get(pluginId, declaration.localId);
          const prepare = Effect.gen(function* () {
            if (
              !registration ||
              registration.releaseId !== releaseId ||
              registration.declaration.version !== declaration.version ||
              registration.declaration.sessionTransition !== "1" ||
              registration.implementation.transition === undefined ||
              !registration.evidence
            )
              return yield* new ContextPreparationError({ reason: "unavailable", pluginId });
            const workspace = yield* registration.evidence(request.scope).readWorkspace.pipe(
              Effect.tapError((error) =>
                Effect.logDebug("Session transition evidence unavailable", {
                  pluginId,
                  reason: error.reason,
                }),
              ),
              Effect.mapError(
                () => new ContextPreparationError({ reason: "unavailable", pluginId }),
              ),
            );
            if (
              workspace.projectArchived ||
              workspace.threadArchived ||
              workspace.projectDeleted ||
              workspace.threadDeleted ||
              canonicalJson(workspace.scope) !== canonicalJson(request.scope)
            )
              return undefined;
            const coverage = Object.freeze({ ...range, revision: workspace.revision });
            const maxSummaryBytes = Math.min(MAX_CONTEXT_BYTES, Math.floor(input.budgetBytes));
            const source = {
              pluginId,
              scope: request.scope,
              evidenceVersion: registration.evidenceVersion ?? "1",
              revision: coverage.revision,
            };
            const key = ContextDeliveryStore.contextSourceKey(source);
            const reads = new Map<string, ContextDeliveryStore.ContextSourceRevision>([
              [key, source],
            ]);
            const inconsistent = { value: false };
            const isGenerationCurrent = () =>
              registration.isCurrent() && registry.declarations().includes(entry);
            const isCurrent = Effect.fn("ContextCoordinator.isTransitionCurrent")(function* (
              committedSequence?: number,
            ) {
              if (!isGenerationCurrent() || inconsistent.value) return false;
              const sources = new Map(reads);
              if (committedSequence !== undefined) {
                sources.set(key, {
                  ...source,
                  revision: evidenceRevision(
                    committedSequence,
                    source.evidenceVersion === "3" ? "execution" : "thread",
                  ),
                });
              }
              // Both source checks share one SQLite snapshot. Read its history only once.
              const current = yield* Effect.cached(
                Effect.gen(function* () {
                  if (!isGenerationCurrent()) return false;
                  if (committedSequence === undefined) {
                    const latest = yield* input.coverage;
                    if (
                      latest?.fromRunOrdinal !== range.fromRunOrdinal ||
                      latest.throughRunOrdinal !== range.throughRunOrdinal
                    )
                      return false;
                    if (!(yield* deliveries.assertReplayable(request).pipe(Effect.isSuccess)))
                      return false;
                  }
                  return yield* deliveries
                    .transitionHistoryAvailable(request, pluginId, coverage)
                    .pipe(Effect.orElseSucceed(() => false));
                }),
              );
              const changes = yield* deliveries
                .checkSources([...sources.values()], current)
                .pipe(Effect.result);
              return (
                changes._tag === "Success" && changes.success.length === 0 && isGenerationCurrent()
              );
            });
            if (!(yield* isCurrent())) return undefined;
            const proposal = yield* call(
              "transition",
              { registration, reads, inconsistent },
              request,
              invoke(
                registration.implementation.transition.bind(registration.implementation),
                Object.freeze({ turn: request, coverage, maxSummaryBytes }),
              ).pipe(
                Effect.flatMap(Schema.decodeEffect(FeatureContextTransition)),
                Effect.mapError((cause) => new ContextCallbackError({ cause })),
              ),
            );
            if (proposal.action === "continue") return undefined;
            if (
              canonicalJson(proposal.coverage) !== canonicalJson(coverage) ||
              !proposal.summary.trim() ||
              byteLength(proposal.summary) > maxSummaryBytes
            )
              return yield* new ContextPreparationError({ reason: "invalid-source", pluginId });
            if (!(yield* isCurrent()))
              return yield* new ContextPreparationError({ reason: "stale", pluginId });
            return Object.freeze({
              summary: proposal.summary,
              coverage,
              pluginId,
              releaseId,
              contributorId: declaration.localId,
              isCurrent,
              isGenerationCurrent,
            });
          });
          const result = yield* Effect.result(prepare);
          if (result._tag === "Failure") {
            if (declaration.policy === "required") return yield* result.failure;
            continue;
          }
          if (!result.success) continue;
          if (selected) return yield* new ContextPreparationError({ reason: "invalid-source" });
          selected = result.success;
        }
        return Option.fromUndefinedOr(selected);
      },
    );

    const summarizers = () =>
      registry.declarations().filter(({ declaration }) => declaration.handoffSummary === "1");
    const summarizeWith = Effect.fn("ContextCoordinator.summarizeWith")(function* (
      { pluginId, releaseId, declaration }: ContextRegistry.ContextDeclaration,
      input: Parameters<ContextCoordinator["Service"]["summarizeHandoff"]>[0],
    ) {
      yield* ready;
      if (input.stalePluginIds.has(pluginId))
        return yield* new ContextPreparationError({ reason: "stale", pluginId });
      const registration = registry.get(pluginId, declaration.localId);
      const summarize = registration?.implementation.summarizeHandoff;
      if (!registration || registration.releaseId !== releaseId || !summarize)
        return yield* new ContextPreparationError({ reason: "unavailable", pluginId });
      const request = yield* makeRequest(input.turn);
      const items = yield* deliveries.handoffItems(
        input.turn.projectId,
        input.threadIds,
        input.itemIds,
      );
      const state = {
        registration,
        reads: new Map<string, ContextDeliveryStore.ContextSourceRevision>(),
        inconsistent: { value: false },
      };
      const summaries = yield* call(
        "summarizeHandoff",
        state,
        request,
        invoke(
          summarize.bind(registration.implementation),
          Object.freeze({
            turn: request,
            items: Object.freeze(items.map((item) => Object.freeze({ ...item }))),
          }),
        ).pipe(
          Effect.flatMap(decodeHandoffSummaries),
          Effect.mapError((cause) => new ContextCallbackError({ cause })),
        ),
      );
      const citable = new Set(items.map(({ itemId }) => itemId));
      // Deleting on use also refuses an item that two summaries cite.
      if (summaries.some(({ itemIds }) => itemIds.some((id) => !citable.delete(id))))
        return yield* new ContextPreparationError({ reason: "invalid-source", pluginId });
      const sources = [...state.reads.values()].map((source) =>
        "evidenceVersion" in source && !source.projectThread
          ? { ...source, startsRunId: request.runId }
          : source,
      );
      const isCurrent = deliveries.checkSources(sources).pipe(
        Effect.map((changed) => changed.length === 0 && registration.isCurrent()),
        Effect.orElseSucceed(() => false),
      );
      if (state.inconsistent.value || !(yield* isCurrent))
        return yield* new ContextPreparationError({ reason: "stale", pluginId });
      return summaries.map(({ text, itemIds }) => ({
        pluginId,
        text,
        coveredItemIds: itemIds,
        isCurrent,
      }));
    });

    return ContextCoordinator.of({
      hasHandoffSummaries: ready.pipe(
        Effect.map(() =>
          summarizers().some(({ pluginId, releaseId, declaration }) => {
            const registration = registry.get(pluginId, declaration.localId);
            return (
              registration?.releaseId === releaseId &&
              registration.implementation.summarizeHandoff !== undefined
            );
          }),
        ),
        Effect.orElseSucceed(() => false),
      ),
      summarizeHandoff: Effect.fn("ContextCoordinator.summarizeHandoff")((input) =>
        Effect.forEach(
          summarizers().filter(({ pluginId }) => input.pluginIds?.has(pluginId) ?? true),
          (entry) =>
            summarizeWith(entry, input).pipe(
              Effect.catchCause((cause) => {
                const { pluginId } = entry;
                const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                return Effect.logWarning("Handing off without a plugin's summary", {
                  pluginId,
                  reason: error?.reason ?? "internal",
                }).pipe(Effect.as([{ pluginId, unavailable: true as const }]));
              }),
            ),
        ).pipe(Effect.map((offers) => offers.flat())),
      ),
      hasSessionTransitions: ready.pipe(
        Effect.map(() =>
          registry
            .declarations()
            .some(
              ({ declaration }) =>
                declaration.sessionTransition === "1" && declaration.phases.includes("start"),
            ),
        ),
        Effect.orElseSucceed(() => false),
      ),
      prepareSessionTransition,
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
