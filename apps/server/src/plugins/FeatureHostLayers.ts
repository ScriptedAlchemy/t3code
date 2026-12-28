import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { layerPluginTaskExecution } from "../orchestration-v2/PluginTaskExecution.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FeatureCheckoutGit from "./FeatureCheckoutGit.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import * as FeatureProjectWorkers from "./FeatureProjectWorkers.ts";
import * as FeatureWorkerResources from "./FeatureWorkerResources.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as GenerationPort from "./GenerationPort.ts";
import * as PluginDataTools from "./PluginDataTools.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as ThreadPolicyApprovalStore from "./ThreadPolicyApprovalStore.ts";
import * as ThreadPolicyContinuationStore from "./ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyContinuation from "./ThreadPolicyContinuation.ts";
import * as ThreadPolicyRouting from "./ThreadPolicyRouting.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

const domainRegistries = Layer.merge(DomainRegistry.layer, TaskRegistry.layer);
const stores = Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, EffectOutbox.layer);

// The event sink is also built by project and Git services. Its dependencies must
// precede all of them, and cannot depend on the sink or on feature activation.
export const layerEvents = Layer.effect(
  EventSink.FeatureCommitHooks,
  Effect.gen(function* () {
    const contributions = yield* FinalizationContributions.FinalizationContributions;
    const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
    const previews = yield* FeaturePreviews.FeaturePreviews;
    return EventSink.FeatureCommitHooks.of({
      prepareFinalization: Effect.fn("FeatureHostLayers.prepareFinalization")((events) =>
        contributions
          .prepare(events)
          .pipe(
            Effect.map((triggers) =>
              triggers.length === 0 ? undefined : contributions.enqueue(triggers),
            ),
          ),
      ),
      admitFinalization: contributions.admit,
      recordHostEvents: deliveries.recordHostEvents,
      eraseProjectSource: deliveries.eraseProjectSource,
      previewEvents: previews.previewEvents,
      stopThread: previews.stopThread,
      approvals: yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore,
      continuations: yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
    });
  }),
).pipe(
  Layer.provideMerge(Layer.merge(ThreadPolicyRouting.layer, ThreadPolicyContinuation.layer)),
  Layer.provideMerge(
    Layer.mergeAll(
      FinalizationContributions.layer,
      ContextDeliveryStore.layer,
      ContextRegistry.layer,
      ThreadPolicyRegistry.layer,
      ThreadPolicyApprovalStore.layer,
      ThreadPolicyContinuationStore.layer,
      DomainStore.layer,
      PluginDataTools.layer,
      FeaturePreviews.layer,
    ),
  ),
  Layer.provideMerge(domainRegistries),
  Layer.provide(stores),
);

export const layerTasks = Layer.unwrap(
  Effect.gen(function* () {
    const commits = yield* DomainCommit.DomainCommit;
    const generation = yield* GenerationPort.GenerationPort;
    const finalizations = yield* FinalizationContributions.FinalizationContributions;
    return layerPluginTaskExecution(commits, {
      generation,
      admitFinalization: finalizations.admit,
    });
  }),
).pipe(
  Layer.provideMerge(Layer.merge(DomainCommit.layer, GenerationPort.layer)),
  Layer.provideMerge(domainRegistries),
  Layer.provide(stores),
);

/** Checkout byte reads for `query-v3` workers. `layerProjects` refuses those workers without it. */
export const layerCheckoutBytes = Layer.effect(
  FeatureProjectWorkers.CheckoutBytes,
  Effect.map(WorkspaceFileSystem.WorkspaceFileSystem, (fs) => fs.readCheckoutBytes),
);

export const layerProjects = FeatureProjectWorkers.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      FeatureCheckoutIdentity.layer,
      FeatureCheckoutGit.layer,
      FeatureProjectStorageStore.layer,
      FeatureEvidenceHost.layer,
      FeatureProjectRepositories.layer,
      FeatureWorkerResources.layer,
    ),
  ),
  // Fork hook, keep when merging upstream: workers share the app's one file index and
  // watcher instead of adding their own. `workerQueryChannel.ts` says when it can go.
  Layer.provide(
    Layer.effect(
      FeatureProjectWorkers.CheckoutFiles,
      Effect.map(WorkspaceEntries.WorkspaceEntries, (entries) => entries.readIndexedFiles),
    ).pipe(Layer.provide(WorkspaceEntries.layer), Layer.provide(WorkspacePaths.layer)),
  ),
  Layer.provide(Layer.mergeAll(stores, TaskFolderStore.layer, OrchestrationEventStore.layer)),
);
