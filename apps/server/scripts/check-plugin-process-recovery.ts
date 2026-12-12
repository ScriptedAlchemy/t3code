#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  RunId,
  ThreadId,
  ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts";
import {
  ThreadContinuationState,
  threadContinuationDomain,
  threadContinuationIdentity,
  threadContinuationRelease,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { acquireThreadContinuationArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as PolicyProviderFixture from "../src/orchestration-v2/testkit/PolicyProviderFixture.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as ThreadPolicyContinuation from "../src/plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import {
  PluginPolicyProofError,
  approvalScopes,
  assert,
  environmentId,
  projectId,
  modelSelection,
  runtimeLayer,
  seedProject,
  seedThread,
} from "./plugin-policy-proof.ts";

const Phase = Schema.Literals([
  "observations-committed",
  "decisions-in-flight",
  "proposal-committed",
  "approval-committed",
  "recovered",
]);
type Phase = typeof Phase.Type;

const WorkSnapshot = Schema.Struct({
  observationId: Schema.String,
  commandId: CommandId,
  sourceRunId: RunId,
  status: Schema.Literals(["pending", "running", "processed", "cancelled", "failed"]),
  attemptCount: Schema.Int,
  leaseExpiresAt: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.Literals(["complete", "continue", "refused", "approval"])),
  followupRunId: Schema.NullOr(RunId),
  runIds: Schema.Array(RunId),
  messageIds: Schema.Array(MessageId),
  messageTexts: Schema.Array(Schema.String),
  queuedRunIds: Schema.Array(RunId),
  state: ThreadContinuationState,
});
const Checkpoint = Schema.Struct({
  phase: Phase,
  pid: Schema.Int,
  clockMillis: Schema.Int,
  ordinary: WorkSnapshot,
  approval: WorkSnapshot,
  proposal: Schema.NullOr(ThreadPolicyApproval),
  callbacks: Schema.Struct({ routing: Schema.Int, continuation: Schema.Int }),
});
const decodeCheckpoint = Schema.decodeUnknownEffect(Schema.fromJsonString(Checkpoint));
const encodeCheckpoint = Schema.encodeEffect(Schema.fromJsonString(Checkpoint));
const decodeState = Schema.decodeUnknownEffect(ThreadContinuationState);
const checkpointPrefix = "T3_PLUGIN_RECOVERY_CHECKPOINT ";
const ordinaryThreadId = ThreadId.make("plugin-process-recovery:ordinary");
const approvalThreadId = ThreadId.make("plugin-process-recovery:approval");
const principal = "plugin-process-recovery-user";
const scope = { environmentId, projectId, threadId: approvalThreadId };

const readWork = Effect.fn("PluginProcessRecovery.readWork")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const domains = yield* DomainStore.DomainStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const sourceRun = projection.runs.find((run) => run.ordinal === 1);
  if (sourceRun === undefined)
    return yield* new PluginPolicyProofError({ stage: "source-run", cause: threadId });
  const source = yield* ledger.findByRun(threadId, sourceRun.id);
  if (source === null)
    return yield* new PluginPolicyProofError({ stage: "source-observation", cause: threadId });
  const domain = yield* domains.inspect({
    pluginId: threadContinuationIdentity.pluginId,
    domainId: threadContinuationDomain.localId,
    scope: { environmentId, projectId, threadId },
  });
  const effects = yield* outbox.listByCommandId(source.commandId);
  const queuedRunIds = effects.flatMap(({ request, status }) =>
    request.type === "provider-turn.start" && status === "pending" ? [request.runId] : [],
  );
  return {
    observationId: source.observation.observationId,
    commandId: source.commandId,
    sourceRunId: sourceRun.id,
    status: source.status,
    attemptCount: source.attemptCount,
    leaseExpiresAt: source.leaseExpiresAt,
    outcome: source.receipt?.outcome ?? null,
    followupRunId: source.receipt?.followupRunId ?? null,
    runIds: projection.runs.map((run) => run.id),
    messageIds: projection.messages.map((message) => message.id),
    messageTexts: projection.messages.map((message) => message.text),
    queuedRunIds,
    state: yield* decodeState(domain?.state),
  } satisfies typeof WorkSnapshot.Type;
});

const findProposal = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const proposals = yield* orchestrator.listThreadPolicyApprovals({ scope }, approvalScopes);
  yield* assert("at-most-one-captured-decision", () => NodeAssert.ok(proposals.length <= 1));
  return proposals[0] ?? null;
});

const approvalResponse = (proposal: ThreadPolicyApproval) =>
  ({
    scope,
    proposalId: proposal.id,
    commandId: CommandId.make(`${proposal.sourceCommandId}:approve`),
    digest: proposal.digest,
    decision: "approve",
  }) as const satisfies ThreadPolicyApprovalRespondRequest;

const runChild = Effect.fn("PluginProcessRecovery.runChild")(function* (input: {
  readonly phase: Phase;
  readonly filename: string;
  readonly artifactEntry: string;
  readonly finalizedPath: string;
}) {
  const liveClock = yield* Clock.Clock;
  let clockMillis = Date.parse("2026-12-01T00:00:00.000Z");
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => clockMillis,
    currentTimeMillis: Effect.sync(() => clockMillis),
    currentTimeNanosUnsafe: () => BigInt(clockMillis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(clockMillis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: liveClock.monotonicTimeNanos,
    sleep: (duration) => liveClock.sleep(duration),
  };
  const decisionsReady = yield* Deferred.make<void>();
  let preparedDecisions = 0;
  const wrapContinuation = (
    service: ThreadPolicyContinuation.ThreadPolicyContinuation["Service"],
  ): ThreadPolicyContinuation.ThreadPolicyContinuation["Service"] => ({
    ...service,
    prepare: (request) =>
      service.prepare(request).pipe(
        Effect.tap(() =>
          Effect.gen(function* () {
            preparedDecisions++;
            if (preparedDecisions === 2) yield* Deferred.succeed(decisionsReady, undefined);
            return yield* Effect.never;
          }),
        ),
      ),
  });
  let remote:
    | typeof import("@t3tools/plugin-thread-context/thread-continuation-server")
    | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as typeof import("@t3tools/plugin-thread-context/thread-continuation-server");
    return loaded;
  };
  yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.addFinalizer(() =>
      fs.writeFileString(input.finalizedPath, "closed").pipe(Effect.orDie),
    );
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    yield* assert("new-process-loads-the-emitted-public-plugin", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.deepStrictEqual(remote?.policyInvocations(), { routing: 0, continuation: 0 });
    });

    if (input.phase === "observations-committed") {
      yield* seedProject;
      const ordinaryRun = yield* seedThread(ordinaryThreadId);
      const ordinaryResult = yield* PolicyProviderFixture.finishTurn(
        ordinaryThreadId,
        "The build passed.",
      );
      const approvalRun = yield* seedThread(approvalThreadId, true);
      const approvalResult = yield* PolicyProviderFixture.finishTurn(
        approvalThreadId,
        "Two reviews remain.",
      );
      const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* effects.drain();
      yield* assert("provider-completed-both-source-runs", () =>
        NodeAssert.deepStrictEqual([ordinaryResult, approvalResult], [ordinaryRun, approvalRun]),
      );
      const ready = yield* ledger.listReady();
      yield* assert("committed-observations-have-not-reached-a-worker", () =>
        NodeAssert.equal(ready.length, 2),
      );
    } else if (input.phase === "decisions-in-flight") {
      const worker = yield* ThreadPolicyContinuationWorker.processOnce("process-before-crash").pipe(
        Effect.forkScoped,
      );
      yield* Deferred.await(decisionsReady).pipe(
        Effect.raceFirst(
          Fiber.join(worker).pipe(
            Effect.andThen(
              Effect.fail(
                new PluginPolicyProofError({
                  stage: "worker-finished-before-in-flight-checkpoint",
                  cause: "Both validated decisions must remain before their commit boundary.",
                }),
              ),
            ),
          ),
        ),
      );
      yield* assert("worker-reached-both-emitted-callbacks-before-commit", () => {
        NodeAssert.equal(preparedDecisions, 2);
        NodeAssert.deepStrictEqual(remote?.policyInvocations(), { routing: 0, continuation: 2 });
      });
    } else if (input.phase === "proposal-committed") {
      const before = {
        ordinary: yield* readWork(ordinaryThreadId),
        approval: yield* readWork(approvalThreadId),
      };
      const expiresAt = before.ordinary.leaseExpiresAt;
      if (expiresAt === null || before.approval.leaseExpiresAt !== expiresAt)
        return yield* new PluginPolicyProofError({
          stage: "retained-in-flight-leases",
          cause: before,
        });
      clockMillis = Date.parse(expiresAt) - 1;
      const early = yield* ThreadPolicyContinuationWorker.processOnce("before-lease-expiry");
      const unchanged = {
        ordinary: yield* readWork(ordinaryThreadId),
        approval: yield* readWork(approvalThreadId),
      };
      yield* assert("unexpired-worker-leases-cannot-be-reclaimed", () => {
        NodeAssert.equal(early, 0);
        NodeAssert.deepStrictEqual(unchanged, before);
        NodeAssert.deepStrictEqual(remote?.policyInvocations(), { routing: 0, continuation: 0 });
      });
      clockMillis = Date.parse(expiresAt);
      const recovered = yield* ledger.listReady();
      const processed = yield* ThreadPolicyContinuationWorker.processOnce(
        "fresh-process-first-scan",
      );
      yield* assert("fresh-worker-reclaims-both-observations-at-the-exact-lease-expiry", () => {
        NodeAssert.equal(recovered.length, 2);
        NodeAssert.equal(processed, 2);
      });
    } else {
      const proposal = yield* findProposal;
      if (proposal === null)
        return yield* new PluginPolicyProofError({
          stage: "retained-proposal",
          cause: input.phase,
        });
      clockMillis = Math.max(clockMillis, Date.parse(proposal.requestedAt));
      const request = approvalResponse(proposal);
      const before = remote?.policyInvocations();
      if (input.phase === "approval-committed") {
        yield* assert("proposal-is-still-inert-after-process-loss", () =>
          NodeAssert.equal(proposal.status, "pending"),
        );
        const accepted = yield* orchestrator.respondThreadPolicyApproval(
          request,
          approvalScopes,
          principal,
        );
        yield* assert("approval-commits-the-original-captured-decision", () =>
          NodeAssert.equal(accepted.approval.status, "approved"),
        );
      } else {
        const recovered = yield* orchestrator.recoverThreadPolicyApproval(
          request,
          approvalScopes,
          principal,
        );
        const replayed = yield* orchestrator.respondThreadPolicyApproval(
          request,
          approvalScopes,
          principal,
        );
        yield* assert("lost-approval-response-recovers-and-replays-its-exact-receipt", () => {
          NodeAssert.equal(replayed.approval.status, "approved");
          NodeAssert.deepStrictEqual(recovered, { status: "committed", ...replayed });
        });
      }
      yield* assert("captured-approval-never-calls-the-plugin-again", () =>
        NodeAssert.deepStrictEqual(remote?.policyInvocations(), before),
      );
    }

    if (input.phase !== "observations-committed" && input.phase !== "decisions-in-flight") {
      const repeated = yield* ThreadPolicyContinuationWorker.processOnce(
        "fresh-process-repeat-scan",
      );
      yield* assert("processed-receipts-do-not-consume-another-worker-attempt", () =>
        NodeAssert.equal(repeated, 0),
      );
    }
    const checkpoint = {
      phase: input.phase,
      pid: process.pid,
      clockMillis,
      ordinary: yield* readWork(ordinaryThreadId),
      approval: yield* readWork(approvalThreadId),
      proposal: yield* findProposal,
      callbacks: remote?.policyInvocations() ?? { routing: -1, continuation: -1 },
    } satisfies typeof Checkpoint.Type;
    const encoded = yield* encodeCheckpoint(checkpoint);
    yield* Console.log(`${checkpointPrefix}${encoded}`);
    if (input.phase !== "recovered") return yield* Effect.never;
  }).pipe(
    Effect.provide(
      runtimeLayer(
        input.filename,
        [threadContinuationRelease(input.artifactEntry)],
        loader,
        PolicyProviderFixture.layerProvider(modelSelection.instanceId),
        input.phase === "decisions-in-flight" ? wrapContinuation : undefined,
      ).pipe(Layer.provideMerge(PolicyProviderFixture.startedTurnsLayer)),
    ),
    Effect.provideService(Clock.Clock, clock),
    Effect.scoped,
  );
});

const runPhase = Effect.fn("PluginProcessRecovery.runPhase")(function* (input: {
  readonly phase: Phase;
  readonly directory: string;
  readonly filename: string;
  readonly artifactEntry: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const executable = yield* HostProcess.ExecutablePath;
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  const finalizedPath = path.join(input.directory, `${input.phase}.finalized`);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      executable,
      [
        script,
        "child",
        "--phase",
        input.phase,
        "--database",
        input.filename,
        "--artifact-entry",
        input.artifactEntry,
        "--finalized-path",
        finalizedPath,
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
        env: { TMPDIR: input.directory },
        forceKillAfter: "5 seconds",
      },
    ),
  );
  let diagnostics = "";
  const checkpoint = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.tap((line) =>
      Effect.sync(() => {
        if (!line.startsWith(checkpointPrefix))
          diagnostics = `${diagnostics}\n${line}`.slice(-8192);
      }),
    ),
    Stream.filter((line) => line.startsWith(checkpointPrefix)),
    Stream.mapEffect((line) => decodeCheckpoint(line.slice(checkpointPrefix.length))),
    Stream.runHead,
  );
  if (Option.isNone(checkpoint))
    return yield* new PluginPolicyProofError({
      stage: "child-exited-without-checkpoint",
      cause: { phase: input.phase, exitCode: yield* child.exitCode, output: diagnostics },
    });
  yield* assert("checkpoint-belongs-to-the-spawned-process", () => {
    NodeAssert.equal(checkpoint.value.pid, child.pid);
    NodeAssert.notEqual(child.pid, process.pid);
    NodeAssert.equal(checkpoint.value.phase, input.phase);
  });
  if (input.phase === "recovered") {
    const code = yield* child.exitCode;
    const finalized = yield* fs.exists(finalizedPath);
    yield* assert("successful-recovery-closes-its-resources", () => {
      NodeAssert.equal(code, 0);
      NodeAssert.equal(finalized, true);
    });
  } else {
    yield* child.kill({ killSignal: "SIGKILL" });
    const finalized = yield* fs.exists(finalizedPath);
    yield* assert("crash-did-not-run-scope-finalizers", () => NodeAssert.equal(finalized, false));
  }
  return checkpoint.value;
}, Effect.scoped);

export const checkPluginProcessRecovery = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-process-recovery-" });
  const filename = path.join(directory, "state.sqlite");
  const artifact = yield* acquireThreadContinuationArtifacts(0);
  const [observationPhase, inFlightPhase, proposalPhase, approvalPhase, recoveryPhase] =
    Phase.literals;
  const input = { directory, filename, artifactEntry: artifact.entry };
  const [captured, inFlight, proposed, approved, recovered] = yield* Effect.all([
    runPhase({ ...input, phase: observationPhase }),
    runPhase({ ...input, phase: inFlightPhase }),
    runPhase({ ...input, phase: proposalPhase }),
    runPhase({ ...input, phase: approvalPhase }),
    runPhase({ ...input, phase: recoveryPhase }),
  ]);
  yield* assert("fresh-processes-preserve-observations-plans-and-exact-followup-identities", () => {
    const checkpoints = [captured, inFlight, proposed, approved, recovered];
    NodeAssert.equal(new Set(checkpoints.map((entry) => entry.pid)).size, checkpoints.length);
    NodeAssert.deepStrictEqual(
      checkpoints.map((entry) => entry.callbacks),
      [
        { routing: 2, continuation: 0 },
        { routing: 0, continuation: 2 },
        { routing: 0, continuation: 2 },
        { routing: 0, continuation: 0 },
        { routing: 0, continuation: 0 },
      ],
    );
    for (const key of ["ordinary", "approval"] as const) {
      NodeAssert.equal(captured[key].status, "pending");
      NodeAssert.equal(captured[key].runIds.length, 1);
      NodeAssert.equal(captured[key].messageIds.length, 1);
      NodeAssert.deepStrictEqual(captured[key].queuedRunIds, []);
      NodeAssert.deepStrictEqual(captured[key].state, { routed: 1, continued: 0, completed: 0 });
      NodeAssert.equal(inFlight[key].status, "running");
      NodeAssert.equal(inFlight[key].attemptCount, 1);
      NodeAssert.ok(inFlight[key].leaseExpiresAt !== null);
      NodeAssert.ok(Date.parse(inFlight[key].leaseExpiresAt) > inFlight.clockMillis);
      NodeAssert.equal(proposed.clockMillis, Date.parse(inFlight[key].leaseExpiresAt));
      NodeAssert.deepStrictEqual(inFlight[key], {
        ...captured[key],
        status: "running",
        attemptCount: 1,
        leaseExpiresAt: inFlight[key].leaseExpiresAt,
      });
      for (const checkpoint of checkpoints.slice(2)) {
        NodeAssert.equal(checkpoint[key].observationId, captured[key].observationId);
        NodeAssert.equal(checkpoint[key].commandId, captured[key].commandId);
        NodeAssert.equal(checkpoint[key].sourceRunId, captured[key].sourceRunId);
        NodeAssert.equal(checkpoint[key].status, "processed");
        NodeAssert.equal(checkpoint[key].attemptCount, 2);
        NodeAssert.equal(checkpoint[key].leaseExpiresAt, null);
      }
      NodeAssert.equal(recovered[key].outcome, "continue");
      NodeAssert.equal(recovered[key].runIds.length, 2);
      NodeAssert.equal(recovered[key].messageIds.length, 2);
      NodeAssert.deepStrictEqual(recovered[key].queuedRunIds, [recovered[key].runIds[1]]);
      NodeAssert.equal(recovered[key].followupRunId, recovered[key].runIds[1]);
      NodeAssert.deepStrictEqual(recovered[key].state, { routed: 1, continued: 1, completed: 0 });
      NodeAssert.deepStrictEqual(recovered[key], approved[key]);
    }
    NodeAssert.equal(
      recovered.ordinary.messageTexts[1],
      "Review the previous result and complete the next step: The build passed.",
    );
    NodeAssert.equal(
      recovered.approval.messageTexts[1],
      "Review the previous result and complete the next step: Two reviews remain.",
    );
    NodeAssert.deepStrictEqual(proposed.ordinary, recovered.ordinary);
    NodeAssert.equal(inFlight.proposal, null);
    NodeAssert.equal(proposed.approval.outcome, "approval");
    NodeAssert.equal(proposed.approval.followupRunId, null);
    NodeAssert.equal(proposed.approval.runIds.length, 1);
    NodeAssert.equal(proposed.approval.messageIds.length, 1);
    NodeAssert.deepStrictEqual(proposed.approval.queuedRunIds, []);
    NodeAssert.deepStrictEqual(proposed.approval.state, captured.approval.state);
    NodeAssert.equal(proposed.proposal?.status, "pending");
    NodeAssert.equal(recovered.proposal?.status, "approved");
    NodeAssert.equal(recovered.proposal?.id, proposed.proposal?.id);
    NodeAssert.equal(recovered.proposal?.digest, proposed.proposal?.digest);
    NodeAssert.deepStrictEqual(recovered.proposal, approved.proposal);
  });
  yield* Console.log(
    "Federated policy process recovery passed: four SIGKILL boundaries, five fresh Node processes, real SQLite/WAL, durable observations before worker consumption, validated in-flight decisions under live worker leases, exact-expiry reclaim at attempt two, inert approval handoff, and lost approval response recovery. A controlled host clock proved no reclaim one millisecond before expiry without rewriting the leases or sleeping. Uncommitted pure decisions were recomputed; committed receipts recovered without callback replay or duplicate follow-up/outbox work. The source runs completed through the fixture provider, and follow-up starts remained queued across recovery.",
  );
});

const childCommand = Command.make(
  "child",
  {
    phase: Flag.Literals("phase", Phase.literals),
    filename: Flag.String("database"),
    artifactEntry: Flag.String("artifact-entry"),
    finalizedPath: Flag.String("finalized-path"),
  },
  runChild,
);
const command = Command.make(
  "check-plugin-process-recovery",
  {},
  () => checkPluginProcessRecovery,
).pipe(Command.withSubcommands([childCommand]));
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
