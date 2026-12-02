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
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import { FeatureThreadContinuationInput } from "@t3tools/plugin-api/feature-thread-policy";
import {
  ThreadContinuationState,
  threadContinuationDomain,
  threadContinuationIdentity,
  threadContinuationRelease,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import {
  PluginPolicyProofError,
  approvalScopes,
  assert,
  environmentId,
  projectId,
  runtimeLayer,
  seedProject,
  seedThread,
  settleRun,
} from "./plugin-policy-proof.ts";

const Phase = Schema.Literals([
  "observations-committed",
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
      NodeAssert.equal(remote?.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadContinuationInput,
        FeatureThreadContinuationInput,
      );
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.deepStrictEqual(remote?.policyInvocations(), { routing: 0, continuation: 0 });
    });

    if (input.phase === "observations-committed") {
      yield* seedProject;
      const ordinaryRun = yield* seedThread(ordinaryThreadId);
      const approvalRun = yield* seedThread(approvalThreadId, true);
      yield* settleRun(ordinaryThreadId, ordinaryRun, "The build passed.");
      yield* settleRun(approvalThreadId, approvalRun, "Two reviews remain.");
      const ready = yield* ledger.listReady();
      yield* assert("committed-observations-have-not-reached-a-worker", () =>
        NodeAssert.equal(ready.length, 2),
      );
    } else if (input.phase === "proposal-committed") {
      const recovered = yield* ledger.listReady();
      const processed = yield* ThreadPolicyContinuationWorker.processOnce(
        "fresh-process-first-scan",
      );
      yield* assert("fresh-worker-recovers-both-durable-observations", () => {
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

    if (input.phase !== "observations-committed") {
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
      runtimeLayer(input.filename, [threadContinuationRelease(input.artifactEntry)], loader),
    ),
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
  const checkpoint = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.startsWith(checkpointPrefix)),
    Stream.mapEffect((line) => decodeCheckpoint(line.slice(checkpointPrefix.length))),
    Stream.runHead,
  );
  if (Option.isNone(checkpoint))
    return yield* new PluginPolicyProofError({
      stage: "child-exited-without-checkpoint",
      cause: input.phase,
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
  const [observationPhase, proposalPhase, approvalPhase, recoveryPhase] = Phase.literals;
  const input = { directory, filename, artifactEntry: artifact.entry };
  const [captured, proposed, approved, recovered] = yield* Effect.all([
    runPhase({ ...input, phase: observationPhase }),
    runPhase({ ...input, phase: proposalPhase }),
    runPhase({ ...input, phase: approvalPhase }),
    runPhase({ ...input, phase: recoveryPhase }),
  ]);
  yield* assert("fresh-processes-preserve-observations-plans-and-exact-followup-identities", () => {
    const checkpoints = [captured, proposed, approved, recovered];
    NodeAssert.equal(new Set(checkpoints.map((entry) => entry.pid)).size, checkpoints.length);
    NodeAssert.deepStrictEqual(
      checkpoints.map((entry) => entry.callbacks),
      [
        { routing: 2, continuation: 0 },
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
      for (const checkpoint of checkpoints.slice(1)) {
        NodeAssert.equal(checkpoint[key].observationId, captured[key].observationId);
        NodeAssert.equal(checkpoint[key].commandId, captured[key].commandId);
        NodeAssert.equal(checkpoint[key].sourceRunId, captured[key].sourceRunId);
        NodeAssert.equal(checkpoint[key].status, "processed");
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
    "Federated policy process recovery passed: three SIGKILL boundaries, four fresh Node processes, real SQLite/WAL, durable observations before worker consumption, inert approval handoff, and lost approval response recovery. Follow-up identities, message text, queued starts, and captured receipts survived without callback replay or duplicate work. Provider workers were disabled; terminal source events were controlled. This proves host process-loss recovery, not power-loss durability, expired worker leases or external provider exactly-once delivery.",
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
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
