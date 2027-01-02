// oxlint-disable effecttsgo/node-builtin-import -- the model checks read each model's files synchronously, as ci-changes.cjs finds them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect } from "effect-rstest";
import { check, compile } from "tla";

import { modelInputs } from "../.github/scripts/ci-changes.cjs";

// Every `*.tla.ts` model imports the production code that makes its decisions. Each guard breaks
// one rule in that production code and names the property that must then fail, with its trace.
export interface Guard {
  readonly model: string;
  /** [file, text found exactly once, replacement], applied to production code only. */
  readonly edits: ReadonlyArray<readonly [string, string, string]>;
  readonly property: string;
  readonly steps: ReadonlyArray<string>;
}

export const guards: ReadonlyArray<Guard> = [
  {
    model: "apps/server/src/textGeneration/featureProviderCatalog.tla.ts",
    edits: [
      [
        "apps/server/src/textGeneration/FeatureProviderCatalog.ts",
        "return offers.filter((offer) => live.has(offer.instance) && isCurrent(offer));",
        "return offers.every((offer) => live.has(offer.instance) && isCurrent(offer)) ? offers : [];",
      ],
    ],
    property: "selectedOfferSurvivesUnrelatedChanges",
    steps: ["pickerReads", 'unrelatedProviderChanges("replacement")', "taskReads"],
  },
  {
    model: "packages/client-runtime/src/state/threadRewind.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/threadRewindRules.ts",
        'return saved ? "dispatch" : "abort";',
        'return "dispatch";',
      ],
    ],
    property: "nothingIsSentWithoutASavedCopy",
    steps: ["tap", "copyFailsToSave", "sendRequest"],
  },
  {
    model: "packages/client-runtime/src/state/threadRewind.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/threadRewindRules.ts",
        "return !inFlight.has(threadKey);",
        "return true;",
      ],
    ],
    property: "aThreadRewindsOnceAtATime",
    steps: ["tap", "copySaves", "sendRequest", "tap", "copySaves", "sendRequest"],
  },
  {
    model: "packages/client-runtime/src/state/threadRewind.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/threadRewindRules.ts",
        '  if (input.outcomeUnknown) return "lost";\n',
        "",
      ],
    ],
    property: "aRewoundMessageKeepsItsCopy",
    steps: ["tap", "copySaves", "sendRequest", "replyLostAfterRewind"],
  },
  {
    model: "packages/client-runtime/src/state/threadRewind.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/threadRewindRules.ts",
        '  if (input.serverDispatchFailed) return "failed";\n',
        "",
      ],
    ],
    property: "aRewoundMessageKeepsItsCopy",
    steps: ["tap", "copySaves", "sendRequest", "serverFailsAfterRewind"],
  },
  {
    model: "packages/client-runtime/src/state/threadRewind.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/threadRewindRules.ts",
        'return reply !== "refused";',
        "return true;",
      ],
    ],
    property: "aRefusalLeavesNoCopy",
    steps: ["tap", "copySaves", "sendRequest", "serverRefuses"],
  },
  {
    model: "packages/client-runtime/src/state/rewindCopies.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/rewindCopyRules.ts",
        'return (error as { readonly _tag?: unknown } | null)?._tag !== "RewindCopyExists";',
        "return true;",
      ],
    ],
    property: "neverLosesARewoundMessage",
    steps: ["prepare", "saveLands", "serverRewinds", "duplicateSaveFails"],
  },
  {
    model: "packages/client-runtime/src/state/rewindCopies.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/rewindCopyRules.ts",
        "return erasures.slice(since).some((isErased) => isErased(copy));",
        "return false;",
      ],
    ],
    property: "neverKeepsErasedData",
    steps: ["prepare", "userErasesThread", "saveLands"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/threadDetails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/threadDetailsRules.ts",
        "  if (page !== current) return kept;\n",
        "",
      ],
    ],
    property: "staleReportsChangeNothing",
    steps: [
      "openPageKeepingOriginal",
      "openPageKeepingOriginal",
      "firstPageMounts",
      "firstPageDelivers",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/threadDetails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/threadDetailsRules.ts",
        "return kept?.page === page ? null : kept;",
        "return kept;",
      ],
    ],
    property: "rowsOverlayOnlyAMountedPage",
    steps: ["openPageKeepingOriginal", "firstPageMounts", "firstPageDelivers", "firstPageFails"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/threadDetails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/threadDetailsRules.ts",
        " || kept.page !== current) return",
        ") return",
      ],
    ],
    property: "rowsOverlayOnlyAMountedPage",
    steps: [
      "openPageKeepingOriginal",
      "firstPageMounts",
      "firstPageDelivers",
      "openPageKeepingOriginal",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/threadDetails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/threadDetailsRules.ts",
        "report: load.mounted ? placement : null",
        "report: placement",
      ],
    ],
    property: "rowsOverlayOnlyAMountedPage",
    steps: ["openPageKeepingOriginal", "firstPageLays", "firstPageDelivers"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        "export const draftShowApplies = (draftAtStep: string, draftNow: string) => draftAtStep === draftNow;",
        "export const draftShowApplies = (_draftAtStep: string, _draftNow: string) => true;",
      ],
    ],
    property: "neverOverwritesATypedDraft",
    steps: ["hostSendsStep", "userTypes", "pageAnswers"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        "  revisionAtStep === revisionNow;",
        "  revisionAtStep >= 0 && revisionNow >= 0;",
      ],
    ],
    property: "neverWritesOverNewerStorage",
    steps: ["hostSendsStep", "storageWritten", "pageAnswers"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        "export const takesDraftsResult = (sentSeq: number, resultSeq: number) => resultSeq === sentSeq;",
        "export const takesDraftsResult = (sentSeq: number, resultSeq: number) => resultSeq <= sentSeq;",
      ],
    ],
    property: "takesOnlyTheCurrentAnswer",
    steps: ["hostSendsStep", "hostSendsStep", "pageAnswersLate"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        " && now.generation === started.generation",
        "",
      ],
    ],
    property: "nothingLandsAfterAReload",
    steps: ["releaseReloads", "pageAnswersRewind"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        "  live && pinned === answered;",
        "  live || pinned === answered;",
      ],
    ],
    property: "rewindCardsOnlyFromTheOwner",
    steps: ["otherReleaseAnswersRewind"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerDrafts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/draftsRules.ts",
        "  live && pinned === answered;",
        "  pinned === answered;",
      ],
    ],
    property: "nothingLandsAfterAReload",
    steps: ["releaseReloads", "pageAnswersRewind"],
  },
  {
    model: "packages/client-runtime/src/state/draftVersionRetention.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/draftVersionRules.ts",
        "return Array.isArray(attachments) ? (attachments as ReadonlyArray<Attachment>) : [];",
        "return [];",
      ],
    ],
    property: "neverShowsAMissingFile",
    steps: ["cleanupRuns", "userShowsOther"],
  },
  {
    model: "packages/client-runtime/src/state/draftVersionRetention.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/draftVersionRules.ts",
        "return attachments.filter((attachment) => !hidden.some((kept) => sameFile(kept, attachment)));",
        "return attachments;",
      ],
    ],
    property: "neverShowsAMissingFile",
    steps: ["cleanupRuns", "userShowsOther"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pluginSearch.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/searchRules.ts",
        "return resultSeq === sentSeq;",
        "return true;",
      ],
    ],
    property: "screenShowsOnlyTheLastQuery",
    steps: [
      "hostSendsQuery",
      "pageHearsQuery",
      "hostSendsQuery",
      "sourceReads",
      "readAnswers",
      "hostReceives",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pluginSearch.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/searchRules.ts",
        "if (previous !== null) cancel(previous);",
        "",
      ],
    ],
    property: "noSupersededReadAnswers",
    steps: [
      "hostSendsQuery",
      "pageHearsQuery",
      "hostSendsQuery",
      "sourceReads",
      "pageHearsQuery",
      "readAnswers",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pluginSearch.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/searchRules.ts",
        ' && !id.slice(pluginId.length + 1).includes("/")',
        "",
      ],
    ],
    property: "noResultOpensAnotherPluginsPage",
    steps: ["hostSendsQuery", "pageHearsQuery", "sourceNamesAnotherPlugin", "hostReceives"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        'return now.generation === startedOn ? null : "incompatible";',
        "return null;",
      ],
    ],
    property: "noFrameFromAnotherRelease",
    steps: ["startWatch", "replaceRelease", "serverEmitsFrame"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        "if (!now.available) return now.code;",
        "if (!now.available) return null;",
      ],
    ],
    property: "noFrameWithoutGrant",
    steps: ["startWatch", "withdrawRelease", "serverEmitsFrame"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        "if (!mount.feature.canOperate) return false;",
        "",
      ],
    ],
    property: "noCommandWithoutOperate",
    steps: ["loseOperate", "pageCommands"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        "return ownedBy(mount.contributionId, identity.pluginId);",
        "return true;",
      ],
    ],
    property: "noCallToAnotherPlugin",
    steps: ["pageCallsAnotherPlugin"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        'mount.surface === "navigation.page" ||\n    mount.surface === "workspace.panel" ||\n    mount.surface === "screen.view";',
        'mount.surface === "navigation.page";',
      ],
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        ': mount.surface === "view" || mount.surface === "settings.page";',
        ': mount.surface !== "search.source";',
      ],
    ],
    property: "noCallToAnotherPlugin",
    steps: ["openAsWorkspacePanel", "pageCallsAnotherPlugin"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        "return null;",
        "return true;",
      ],
    ],
    property: "noCommandAsAnotherRelease",
    steps: ["stripCommandsAsAnotherPlugin"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/featureBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureBridgeRules.ts",
        "return (mount.feature.config?.featurePlugins ?? []).some(",
        "return [{ pluginId: identity.pluginId, releaseId: identity.releaseId }].some(",
      ],
    ],
    property: "noCommandAsAnotherRelease",
    steps: ["pageCommandsAsOldRelease"],
  },
  {
    model: "apps/server/src/orchestration-v2/wakeDelivery.tla.ts",
    edits: [["apps/server/src/orchestration-v2/wakeDelivery.ts", 'delivery === "text" || ', ""]],
    property: "sourceIsReleased",
    steps: ['changeThread("other","x")', "finishWork", 'dispatchWake("source")', "endRun(TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/wakeDelivery.tla.ts",
    edits: [["apps/server/src/orchestration-v2/wakeDelivery.ts", "run.endedUnstarted || ", ""]],
    property: "sourceIsReleased",
    steps: ["finishWork", 'dispatchWake("source")', "endRun(FALSE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/wakeDelivery.tla.ts",
    edits: [["apps/server/src/orchestration-v2/wakeDelivery.ts", " || run.session !== source", ""]],
    property: "sourceIsReleased",
    steps: ["finishWork", 'dispatchWake("new")', "endRun(TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        "[pluginId, wake.threadId, wake.key]",
        "[pluginId, wake.threadId, wake.text]",
      ],
    ],
    property: "oneKeyWakesOnce",
    steps: ["saveFirst(FALSE)", 'saveSecond("a",TRUE)', "deliverFirst", "deliverSecond"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        "  effect.id;",
        "  `${effect.id}:${effect.attemptCount}`;",
      ],
    ],
    property: "oneKeyWakesOnce",
    steps: ["saveFirst(TRUE)", "deliverFirst", "crash", "deliverFirst"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        '  if (thread.queued) return "queued";\n',
        "",
      ],
    ],
    property: "aQueuedRunIsEnough",
    steps: ["saveFirst(FALSE)", "personWrites", "personWrites", "deliverFirst"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        "!wake.byPerson || thread.stoppedAt > wake.requestedAt",
        "wake.byPerson && thread.stoppedAt > wake.requestedAt",
      ],
    ],
    property: "nothingStartsAfterStop",
    steps: ["saveFirst(FALSE)", "personStops", "deliverFirst"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        "!wake.byPerson || thread.stoppedAt > wake.requestedAt",
        "!wake.byPerson",
      ],
    ],
    property: "nothingStartsAfterStop",
    steps: ["saveFirst(TRUE)", "personStops", "deliverFirst"],
  },
  {
    model: "apps/server/src/orchestration-v2/pluginWake.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/pluginWake.ts",
        ">= PLUGIN_WAKE_LIMIT",
        "> PLUGIN_WAKE_LIMIT",
      ],
    ],
    property: "wakesInARowAreLimited",
    steps: ["saveFirst(FALSE)", 'saveSecond("b",FALSE)', "deliverFirst", "deliverSecond"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'if (tag === "mounted" || tag === "failed") return "settled";',
        'if (tag !== "") return "settled";',
      ],
    ],
    property: "spinnerAlwaysEnds",
    steps: ["olderPage", "pageSaysReady", "pageReceivesMount"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'if (tag === "ready" && load === "settled") return "waiting";',
        "",
      ],
    ],
    property: "spinnerAlwaysEnds",
    steps: [
      "pageSaysReady",
      "pageReceivesMount",
      "pageMounts",
      "pageReloadsItself(TRUE)",
      "pageSaysReady",
      "pageReceivesMount",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'return load !== "timedOut";',
        "return true;",
      ],
    ],
    property: "timedOutLoadStaysFailed",
    steps: ["deadlinePasses", "pageSaysReady"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'return load === "waiting";',
        "return false;",
      ],
    ],
    property: "spinnerAlwaysEnds",
    steps: ["olderServer"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'return tag === "mount" ? { _tag: "failed", reason: "incompatible" } : null;',
        "return null;",
      ],
    ],
    property: "unreadableMountFailsAtOnce",
    steps: ["newerPhone", "pageSaysReady", "pageReceivesMount"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/pageHandshake.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/pageHandshake.ts",
        'if (tag === "mounted" || tag === "failed") return "settled";',
        'if (tag === "mounted") return "settled";',
      ],
    ],
    property: "webViewFailureKeepsItsReason",
    steps: ["webViewFails", "deadlinePasses"],
  },
  {
    model: "tla/device-listing.tla.ts",
    edits: [
      [
        "apps/server/src/device/deviceListing.ts",
        "return !listedIos && hubSimulatorListFailed;",
        "return hubSimulatorListFailed;",
      ],
    ],
    property: "showsWhatEitherListingFound",
    steps: ["create", "list(FALSE,TRUE)"],
  },
  {
    model: "tla/search-folder-decisions.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/keptCheckoutDecisions.ts",
        "batches: [...kept.batches, { names, key: observed.key }]",
        "batches: kept.batches",
      ],
    ],
    property: "neverNamesAnotherProjectsFolder",
    steps: ['search("a")', 'takeFolder("a")', "finish"],
  },
  {
    model: "tla/search-folder-decisions.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/keptCheckoutDecisions.ts",
        "observedAgain[index] === batch.key",
        "true",
      ],
    ],
    property: "neverNamesAnotherProjectsFolder",
    steps: ['search("a")', 'takeFolder("a")', "finish"],
  },
  {
    model: "tla/agent-commands.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/agentCommandsDecisions.ts",
        "return selected ? folder : undefined;",
        "return undefined;",
      ],
    ],
    property: "runningPluginAnswersEveryAgent",
    steps: ["start", "startAgent", "activate(TRUE)", "callProgram"],
  },
  {
    model: "tla/agent-commands.tla.ts",
    edits: [["apps/server/src/plugins/agentCommandsDecisions.ts", "return [root];", "return [];"]],
    property: "stoppedPluginAnswersNobody",
    steps: [
      "start",
      "startAgent",
      "activate(TRUE)",
      "crash",
      "start",
      "activate(FALSE)",
      "callProgram",
    ],
  },
  {
    model: "tla/agent-commands.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/agentCommandsDecisions.ts",
        "return owner === script ? [script, launcher] : [script];",
        "return [];",
      ],
    ],
    property: "stoppedPluginAnswersNobody",
    steps: ["start", "startAgent", "activate(TRUE)", "stopPlugin", "callProgram"],
  },
  {
    model: "tla/codex-session-plugins.tla.ts",
    edits: [
      ["apps/server/src/plugins/codexSessionDecisions.ts", "return !nativeInput;", "return true;"],
    ],
    property: "oneToolControlsTheMac",
    steps: ["installNativeInput", "startSession", "callPlugin", "pluginWrites"],
  },
  {
    model: "tla/codex-session-plugins.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codexSessionDecisions.ts",
        "return open ? send() : refuse();",
        "return send();",
      ],
    ],
    property: "threadsSeeTheFinishedSetup",
    steps: ["startSession", "callPlugin", "callTimesOut", "startThread", "latePluginWrites"],
  },
  {
    model: "tla/plugin-turn.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/composerPluginTurn.ts",
        "implementsPlanId !== undefined && plan !== null",
        "false",
      ],
    ],
    property: "planIsImplementedOnce",
    steps: ["press", "otherClientImplements", "serverTakesFirstTurn"],
  },
  {
    model: "tla/plugin-turn.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/sourcePlanStatus.ts",
        'return plan !== null && plan.status !== "active";',
        "return false;",
      ],
    ],
    property: "planIsImplementedOnce",
    steps: ["press", "otherClientImplements", "serverTakesFirstTurn"],
  },
  {
    model: "tla/plugin-turn.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/composerPluginTurn.ts",
        "return created && !turnStarted;",
        "return created;",
      ],
    ],
    property: "runningThreadIsKept",
    steps: ["press", "serverTakesFirstTurn", "openThreadFails"],
  },
  {
    model: "tla/plugin-turn.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/composerPluginTurn.ts",
        "return created && !turnStarted;",
        "return false;",
      ],
    ],
    property: "noEmptyThreadIsLeft",
    steps: ["press", "otherClientImplements", "serverTakesFirstTurn", "finishRefused"],
  },
  {
    model: "apps/desktop/src/backend/DesktopSharedHomeToken.tla.ts",
    edits: [["apps/desktop/src/backend/bearerTokenRules.ts", "signed ? {", "true ? {"]],
    property: "sharedTokenReachesOnlyTheOwner",
    steps: ["ownerStops", "strangerAtTheOwnersPort", "useSharedHome"],
  },
  {
    model: "apps/desktop/src/backend/DesktopSharedHomeToken.tla.ts",
    edits: [["apps/desktop/src/backend/bearerTokenRules.ts", " && now < passed.until", ""]],
    property: "sharedTokenReachesOnlyTheOwner",
    steps: ["useSharedHome", "ownerStops", "strangerAtTheOwnersPort", "useSharedHome"],
  },
  {
    model: "apps/desktop/src/backend/DesktopSharedHomeToken.tla.ts",
    edits: [["packages/contracts/src/lanDiscoveryMessage.ts", ", address, port]", ", address]"]],
    property: "sharedTokenReachesOnlyTheOwner",
    steps: ["ownerStops", "strangerAtTheOwnersPort", "ownerRestarts", "useSharedHome"],
  },
  {
    model: "apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts",
    edits: [
      [
        "apps/server/src/auth/desktopSessionRules.ts",
        'session.method === "bearer-access-token" &&',
        "false &&",
      ],
    ],
    property: "leakedTokenFailsOnTheNextServer",
    steps: ["logIn", "handOut", "exit", "leak", "start(FALSE)"],
  },
  {
    model: "apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts",
    edits: [
      [
        "apps/server/src/auth/desktopSessionRules.ts",
        "(session.subject === DESKTOP_BOOTSTRAP_SUBJECT || session.subject === sharedHomeSubject)",
        "true",
      ],
    ],
    property: "pairedDevicesStaySignedIn",
    steps: ["exit", "start(FALSE)"],
  },
  {
    model: "apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts",
    edits: [["apps/desktop/src/backend/bearerTokenRules.ts", "`${pid}:${port}`", "`${port}`"]],
    property: "pagesGetATokenTheServerAccepts",
    steps: ["logIn", "exit", "start(FALSE)", "handOut"],
  },
  {
    model: "apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/bearerTokenRules.ts",
        "serverNow === session.server ? ",
        "true ? ",
      ],
    ],
    property: "pagesGetATokenTheServerAccepts",
    steps: ["logIn", "exit", "start(FALSE)", "handOut"],
  },
  {
    model: "apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts",
    edits: [
      [
        "apps/server/src/auth/desktopSessionRules.ts",
        'grantMethod === "desktop-bootstrap";',
        "false;",
      ],
    ],
    property: "leakedTokenFailsOnceTheAppIsBack",
    steps: ["logIn", "handOut", "exit", "leak", "start(TRUE)", "logIn", "handOut"],
  },
  {
    model: "tla/linked-items-arrangement.tla.ts",
    edits: [
      [
        "packages/plugin-api/src/uiViewArrangement.ts",
        "return failed ? fallback : view;",
        "return view;",
      ],
    ],
    property: "failedViewsChangeNothing",
    steps: ['hide("outer","top")', 'fail("outer")', 'fail("inner")'],
  },
  {
    model: "tla/linked-items-arrangement.tla.ts",
    edits: [
      [
        "packages/plugin-api/src/uiViewArrangement.ts",
        "[...(outer.hiddenIds ?? []), ...(inner.hiddenIds ?? [])]",
        "[...(inner.hiddenIds ?? [])]",
      ],
    ],
    property: "hiddenRowsStayHidden",
    steps: ['hide("outer","top")'],
  },
  {
    model: "tla/linked-items-arrangement.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/linkedItemsOrder.ts",
        "(chainRanks.get(left.chainKey) ?? 0) - (chainRanks.get(right.chainKey) ?? 0)",
        "rank(idOf(left)) - rank(idOf(right))",
      ],
    ],
    property: "stacksStayTogether",
    steps: ['putFirst("outer","top")'],
  },
  {
    model: "apps/server/src/orchestration-v2/stepEvidence.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        'return kind === "node" ? ["stored", "rebuilt"] : ["stored"];',
        'return ["stored"];',
      ],
    ],
    property: "everySavedStepHasItsNode",
    steps: ["editReports", "save", "readNodes"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepEvidence.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "return names.map((name, index) => ({ name, sequence: first + index }));",
        "return [];",
      ],
    ],
    property: "everySavedStepIsNamedInTheChanges",
    steps: ["editReports", "save", "followChanges"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepEvidence.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "sequence: first + index",
        "sequence: first",
      ],
    ],
    property: "everySavedStepIsNamedInTheChanges",
    steps: ["editReports", "commandReports", "save", "followChanges"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "Math.max(input.lastSave + input.gap, ",
        "Math.max(input.lastSave, ",
      ],
    ],
    property: "waitingWorkersShareOneSaveInAGap",
    steps: [
      "busyReports",
      "workerWaits",
      "saverStarts",
      "saverCommits",
      "busyReports",
      "saverStarts",
    ],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "input.unsaved.filter((step) => input.followed.includes(step.projectId))",
        "input.unsaved.slice()",
      ],
    ],
    property: "anIdleProjectIsNotSaved",
    steps: ["idleReports", "saverStarts"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "!save.taken.some(",
        "!save.written.some(",
      ],
    ],
    property: "aRecordTooOldToWriteAsksForNoMoreSaves",
    steps: ["busyReports", "threadPasses", "readStarts"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "return read.now - read.savedAt >= read.gap || read.now - read.unsavedSince >= read.gap;",
        "return false;",
      ],
    ],
    property: "aReadShowsEveryStepOlderThanTheGap",
    steps: ["busyReports", "clockTicks", "clockTicks", "readStarts"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "return read.now - read.savedAt >= read.gap || read.now - read.unsavedSince >= read.gap;",
        "return true;",
      ],
    ],
    property: "aReadSavesAThreadOnceInAGap",
    steps: ["busyReports", "readStarts", "clockTicks", "busyReports", "readStarts"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "if (read.boundToSnapshot || read.now < read.readUntil) return false;",
        "if (read.now < read.readUntil) return false;",
      ],
    ],
    property: "aReadKeepsItsOwnSnapshot",
    steps: ["busyReports", "readContinues"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepEvidence.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "return reported !== status;",
        "return true;",
      ],
    ],
    property: "textAloneIsNotSaved",
    steps: ["editReports", "textStreams"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "Math.max(input.lastSave + input.gap, ",
        "Math.max(input.lastSave + 2 * input.gap, ",
      ],
    ],
    property: "aWaitingWorkerSeesAStepWithinTheGap",
    steps: ["busyReports", "workerWaits", "clockTicks", "clockTicks", "clockTicks"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "Math.min(...due.map((step) => step.readUntil))",
        "input.lastSave",
      ],
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "due.filter((step) => step.readUntil <= at)",
        "due",
      ],
    ],
    property: "aThreadIsNotSavedWhileAPluginPagesThroughIt",
    steps: ["busyReports", "workerWaits", "readContinues", "saverStarts"],
  },
  {
    model: "apps/server/src/orchestration-v2/stepSaver.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stepEvidence.ts",
        "read.boundToSnapshot || read.now < read.readUntil",
        "read.boundToSnapshot",
      ],
    ],
    property: "aThreadIsNotSavedWhileAPluginPagesThroughIt",
    steps: ["busyReports", "readContinues", "readStarts"],
  },
  {
    model: "tla/plugin-read-proof.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/workerReadProof.ts",
        '(["read", "prove"] as const) : (["prove", "read", "prove"] as const)',
        '(["read"] as const) : (["prove", "read"] as const)',
      ],
    ],
    property: "onlySendsWhatWasReadWithAccess",
    steps: ["askForBatch", "proveBefore", "revoke", "readBatch"],
  },
  {
    model: "tla/plugin-read-proof.tla.ts",
    edits: [["apps/server/src/plugins/workerReadProof.ts", "  proof.proven = false;\n", ""]],
    property: "everyReadFollowsAPassedProof",
    steps: [
      "askForBatch",
      "proveBefore",
      "readBatch",
      "proveAfter",
      "revoke",
      "askForBatch",
      "readBatch",
      "proveAfter",
      "askForBatch",
      "readBatch",
    ],
  },
  {
    model: "tla/mobile-side-question.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/sideQuestionRules.ts",
        "if (unsent.size === 0) return drafts;",
        "return drafts;",
      ],
    ],
    property: "closingTheAppKeepsQuestion",
    steps: ["send"],
  },
  {
    model: "tla/mobile-side-question.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/sideQuestionRules.ts",
        "return `${first}\\n\\n${second}`;",
        "return `${second}\\n\\n${first}`;",
      ],
    ],
    property: "questionStaysPrivate",
    steps: ["send", "typeMore", "sendFails", "send"],
  },
  {
    model: "tla/mobile-side-question.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/sideQuestionRules.ts",
        "const current = draftsWithUnsentAhead(input.drafts, input.unsent, input.putAhead);",
        "const current = input.drafts;",
      ],
    ],
    property: "signedOutQuestionIsKept",
    steps: ["send", "signOut"],
  },
  {
    model: "tla/mobile-side-question.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/sideQuestionRules.ts",
        "forgetUnsent(input.unsent, (draftKey) => draftKey === key);",
        "",
      ],
    ],
    property: "questionStaysWithItsAccount",
    steps: ["send", "signOut", "sendFails"],
  },
  {
    model: "tla/mobile-side-question.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/sideQuestionRules.ts",
        "if (turn?.messageId !== undefined) return",
        "if (false) return",
      ],
    ],
    property: "unchangedQuestionRunsOnce",
    steps: ["send", "runOnServer", "sendFails", "send", "runOnServer"],
  },
  {
    model: "tla/phone-plugin-actions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/changeRules.ts",
        "(pending: string | null) => pending === null",
        "(pending: string | null) => true",
      ],
    ],
    property: "oneChangeAtATime",
    steps: ['tap("uninstall")', 'tap("enable")', "answer(TRUE)"],
  },
  {
    model: "tla/phone-plugin-actions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/changeRules.ts",
        "failed && !outcomeUnknown();",
        "false;",
      ],
    ],
    property: "settledPageShowsTheAnswer",
    steps: ['tap("enable")', 'otherClient("absent")', "serverHandles", "settle"],
  },
  {
    model: "tla/phone-plugin-actions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/changeRules.ts",
        'action !== "previewRegistry" && action !== "previewRollback";',
        "false;",
      ],
    ],
    property: "settledPageShowsTheAnswer",
    steps: ['tap("enable")', "serverHandles", "settle"],
  },
  {
    model: "tla/phone-plugin-actions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/queryConnection.ts",
        "previousSession === nextSession &&",
        "true ||",
      ],
    ],
    property: "connectedPageIsNotStale",
    steps: ['tap("enable")', "serverHandles", "disconnect", "reconnect"],
  },
  {
    model: "tla/plugin-change.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/screenChangeRules.ts",
        "earlier ?? create();",
        "create();",
      ],
    ],
    property: "savesOnce",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgain", "serverRuns"],
  },
  {
    model: "tla/plugin-change.tla.ts",
    edits: [["apps/server/src/plugins/commandRules.ts", "receipt !== null;", "false;"]],
    property: "savesOnce",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgain", "serverRuns"],
  },
  {
    model: "tla/plugin-change.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/commandRules.ts",
        "confirm !== undefined && confirmed !== true;",
        "false;",
      ],
    ],
    property: "savesOnlyWhatWasAgreed",
    steps: ["callUnconfirmed", "serverRuns"],
  },
  {
    model: "tla/plugin-change.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/screenChangeRules.ts",
        "again || replyUncertain;",
        "replyUncertain;",
      ],
    ],
    property: "saysNothingChangedOnlyThen",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgainFails"],
  },
  {
    model: "tla/plugin-screen.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/state/environmentRpcKey.ts",
        "[target.environmentId, target.input]",
        "[target.environmentId, { ...(target.input as object), parameters: null }]",
      ],
    ],
    property: "neverShowsAnOlderSubmit",
    steps: [
      "open",
      "serverAnswers(0)",
      "answerArrives(0)",
      "restartPlugin",
      "submit",
      "serverAnswers(0)",
      "answerArrives(0)",
    ],
  },
  {
    model: "tla/plugin-screen.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/screenRequest.ts",
        "source: screen.source,",
        'source: { ...screen.source, generation: "" },',
      ],
    ],
    property: "settledPageIsFromTheRunningPlugin",
    steps: ["open", "serverAnswers(0)", "restartPlugin", "answerArrives(0)"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/ownServerRules.ts",
        'return owner ?? "look-again";',
        "return owner;",
      ],
    ],
    property: "waitsForAnOwnerThatIsStarting",
    steps: ["lock(TRUE)", "refused", "look"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [["apps/desktop/src/backend/ownServerRules.ts", "  inBackground(look);", "  look;"]],
    property: "quittingNeverWaits",
    steps: ["lock(FALSE)", "refused", "quit"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/ownServerRules.ts",
        "return state.ready || !state.desiredRunning ? state.ready : undefined;",
        "return true;",
      ],
    ],
    property: "tokenReachesOnlyItsOwnServer",
    steps: ["die", "stranger", "ask", "send"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [
      [
        "apps/web/src/environments/primary/keepsRequestAddress.ts",
        "requestOrigin === currentOrigin ||",
        "true ||",
      ],
    ],
    property: "tokenReachesOnlyItsOwnServer",
    steps: ["die", "stranger", "ask", "restart", "send"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [["apps/desktop/src/backend/ownServerRules.ts", "  ready: false,\n", ""]],
    property: "tokenReachesOnlyItsOwnServer",
    steps: ["die", "stranger", "ask", "send"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [
      ["packages/client-runtime/src/connection/primaryServer.ts", "current ?? saved;", "saved;"],
    ],
    property: "reconnectsStartAtTheCurrentAddress",
    steps: ["die", "stranger", "restart", "reconnect"],
  },
  {
    model: "apps/desktop/src/backend/DesktopOwnServer.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/connection/primaryServer.ts",
        "current.httpBaseUrl === used.httpBaseUrl && current.token === used.token;",
        "true;",
      ],
    ],
    property: "tokenReachesOnlyItsOwnServer",
    steps: ["reconnect", "die", "stranger", "restart", "authorize"],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [["apps/desktop/src/backend/portInUseRules.ts", 'return "move";', 'return "restart";']],
    property: "neverStuckSilently",
    steps: [
      "setUp(FALSE,FALSE,FALSE,FALSE)",
      'scan("a")',
      'scan("b")',
      'hold("a")',
      'hold("b")',
      'react("b")',
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [
      [
        "apps/server/src/desktopPortDecisions.ts",
        'return loopback ? "0.0.0.0" : "127.0.0.1";',
        "return undefined;",
      ],
    ],
    property: "strangerNeverAnswersForALiveServer",
    steps: [
      "setUp(TRUE,FALSE,FALSE,FALSE)",
      'scan("b")',
      'hold("b")',
      'bind("b")',
      'release("b")',
      'becomeReady("b")',
      "strangerTakesLocalAddress",
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [
      ["apps/desktop/src/backend/portInUseRules.ts", 'if (configured) return "configured";', ""],
    ],
    property: "configuredPortNeverChanges",
    steps: [
      "setUp(FALSE,FALSE,TRUE,FALSE)",
      'scan("a")',
      'scan("b")',
      'hold("b")',
      'hold("a")',
      'react("a")',
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [["apps/server/src/desktopPortDecisions.ts", 'other === "127.0.0.1";', "false;"]],
    property: "strangerNeverAnswersForALiveServer",
    steps: [
      "setUp(TRUE,FALSE,FALSE,FALSE)",
      'scan("b")',
      'hold("b")',
      'bind("b")',
      'release("b")',
      'becomeReady("b")',
      "strangerTakesLocalAddress",
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [["apps/desktop/src/backend/portInUseRules.ts", "? 1 : 2", "? 1 : 1"]],
    property: "twoAppsBothStart",
    steps: [
      "setUp(TRUE,FALSE,FALSE,FALSE)",
      'scan("a")',
      'scan("b")',
      'hold("a")',
      'hold("b")',
      'bind("a")',
      'bind("b")',
      'exit("a")',
      'exit("b")',
      'react("a")',
      'react("b")',
      'hold("a")',
      'hold("b")',
      'bind("a")',
      'bind("b")',
      'exit("a")',
      'exit("b")',
      'react("a")',
      'react("b")',
      'hold("a")',
      'bind("a")',
      'hold("b")',
      'react("b")',
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/portInUseRules.ts",
        'if (configured) return "configured";',
        'if (configured) return "restart";',
      ],
    ],
    property: "neverStuckSilently",
    steps: [
      "setUp(FALSE,FALSE,TRUE,FALSE)",
      'scan("a")',
      'scan("b")',
      'hold("b")',
      'hold("a")',
      'react("a")',
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [
      [
        "apps/server/src/desktopPortDecisions.ts",
        'return desktop ? "refuse-if-answered" : "bind";',
        'return "bind";',
      ],
      ["apps/server/src/desktopPortDecisions.ts", "desktop === true;", "false;"],
    ],
    property: "neverStuckSilently",
    steps: [
      "setUp(FALSE,TRUE,FALSE,FALSE)",
      'scan("a")',
      'scan("b")',
      'hold("a")',
      'bind("a")',
      'hold("b")',
    ],
  },
  {
    model: "apps/desktop/src/backend/DesktopBackendPort.tla.ts",
    edits: [
      [
        "apps/server/src/desktopPortDecisions.ts",
        'if (remoteClientsAllowed) return "hold-other-address";',
        'return "hold-other-address";',
      ],
    ],
    property: "policyNeverListensOnTheNetwork",
    steps: ["setUp(FALSE,TRUE,FALSE,FALSE)", 'scan("a")', 'hold("a")'],
  },
  {
    model: "tla/plugin-restart.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/restartRelaunch.ts",
        "bootstrap.featureActivation !== undefined || bootstrap.providerActivation !== undefined",
        "false",
      ],
    ],
    property: "restartAppliesChanges",
    steps: ["changePlugins", "pressRestart", "superviseStop"],
  },
  {
    model: "tla/plugin-restart.tla.ts",
    edits: [["apps/server/src/plugins/launchSelection.ts", "pin !== undefined;", "false;"]],
    property: "windowAndBackendAgree",
    steps: ["changePlugins", "stopUnasked", "superviseStop"],
  },
  {
    model: "tla/plugin-restart.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/launchSelection.ts",
        "heldBefore.filter((pluginId) => !waiting.has(pluginId))",
        "[]",
      ],
    ],
    property: "windowAndBackendAgree",
    steps: ["allow", "stopUnasked", "superviseStop"],
  },
  {
    model: "tla/plugin-restart.tla.ts",
    edits: [
      ["apps/desktop/src/backend/restartRelaunch.ts", "exitCode === requestedCode;", "true;"],
    ],
    property: "onlyARequestRelaunches",
    steps: ["stopUnasked", "superviseStop"],
  },
  {
    model: "tla/plugin-restart.tla.ts",
    edits: [
      [
        "apps/desktop/src/backend/restartRelaunch.ts",
        "[steps.stopBackend, steps.savePage, steps.exit]",
        "[steps.savePage, steps.stopBackend, steps.exit]",
      ],
    ],
    property: "relaunchKeepsText",
    steps: ["pressRestart", "superviseStop", "type", "relaunch"],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        ": (pendingChildSources ?? []);",
        ": [];",
      ],
    ],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        "(captured.settled === true && state.live) ||",
        "state.live ||",
      ],
    ],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        "markSettled: true } as const",
        "markSettled: false } as const",
      ],
    ],
    property: "stoppedSourceCannotDelegate",
    steps: [
      "commitStop(TRUE,FALSE)",
      "sendLaterWork",
      "completeSource",
      "reportBackgroundWork",
      "holdLaterWork",
      "runCleanup",
      "delegateLocally",
    ],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        'return runs.filter((run) => run.status !== "queued");',
        "return [];",
      ],
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        "markSettled: true } as const",
        "markSettled: false } as const",
      ],
    ],
    property: "stoppedSourceCannotDelegate",
    steps: [
      "commitStop(TRUE,TRUE)",
      "sendLaterWork",
      "completeSource",
      "runCleanup",
      "followUpRemotely",
    ],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        "return scope !== undefined;",
        "return true;",
      ],
    ],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "tla/delegated-stop.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        ": { steerRunId: runId };",
        ": {};",
      ],
    ],
    property: "laterSteerIsKept",
    steps: [
      "commitStop(TRUE,FALSE)",
      "completeSource",
      "sendLaterWork",
      "parkSteerForLaterWork",
      "runCleanup",
    ],
  },
  {
    model: "tla/task-cancel.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/cancelledTaskFollowUps.ts",
        'persons: !answersTask && queuedMessageOwner(message) === "user"',
        "persons: false",
      ],
    ],
    property: "personsMessageIsKept",
    steps: ["editOlder", "cancelTask"],
  },
  {
    model: "tla/task-cancel.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/cancelledTaskFollowUps.ts",
        "if (!persons || !ofTask || run.policyWork !== undefined) return [];",
        "if (!persons || !ofTask || run !== input.pending.at(-1)) return [];",
      ],
    ],
    property: "keptMessageLeavesTheTask",
    steps: ["editOlder", "cancelTask", "runOlder"],
  },
  {
    model: "tla/task-cancel.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/cancelledTaskFollowUps.ts",
        "removed: queued.flatMap(({ run, persons }) => (persons ? [] : [run])),",
        "removed: [] as Array<Run>,",
      ],
    ],
    property: "cancelledTaskEnds",
    steps: ["cancelTask", "editNewer", "removeQueued"],
  },
  {
    model: "tla/stop-commit.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        '(run) => run.status === "preparing" || run.status === "starting" || run.status === "running",',
        "() => false,",
      ],
    ],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,FALSE)", "restartServer", "resumeSource"],
  },
  {
    model: "tla/stop-commit.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        'return run.queueHeld === true ? "keep" : "hold";',
        'return "keep";',
      ],
    ],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,TRUE)", "completeSource", "startQueued"],
  },
  {
    model: "tla/stop-commit.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        "return cohortRunIds;",
        "return new Set<Id>();",
      ],
    ],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(TRUE,FALSE)", "completeSource", "finishGrandchild"],
  },
  {
    model: "tla/stop-commit.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/capturedStopCleanup.ts",
        "captured.settled === true ||\n    runs.some((run) => run.ordinal > captured.lastRunOrdinal || !wasCaptured(captured, run))",
        "false",
      ],
    ],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "tla/stop-commit.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        'item.type === "run_interrupt_request" ||\n',
        "",
      ],
    ],
    property: "retriedRunCanDelegate",
    steps: ["commitStop(FALSE,FALSE)", "deliverInterrupt", "retrySource"],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        'commandType === "prepared-run.retry" && status === "preparing";',
        "false;",
      ],
    ],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        'item.type === "run_interrupt_request" ||\n',
        "",
      ],
    ],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/threadPolicyStopFence.ts",
        "if (!coversLaterStarted) return",
        "if (true) return",
      ],
    ],
    property: "stoppedWorkNeverStarts",
    steps: [
      "stopThread",
      "sendLaterMessage",
      "delegate",
      "completeRun",
      "retryPreparation",
      "stopThread",
      "retryPreparation",
      "startWork",
    ],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/stopDecisions.ts",
        '? status === "failed" || status === "interrupted"',
        "? true",
      ],
    ],
    property: "onlyAnEndedPreparationIsRetried",
    steps: ["retryPreparation"],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/threadPolicyStopFence.ts",
        "stoppedRunOrdinal: Math.max(fence.stoppedRunOrdinal, latestRunOrdinal),",
        "stoppedRunOrdinal: fence.stoppedRunOrdinal,",
      ],
    ],
    property: "stoppedWorkNeverStarts",
    steps: [
      "startPreparedRun",
      "delegateFromA",
      "completeRun",
      "sendLaterMessage",
      "stopThread",
      "startWorkOfA",
    ],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/threadPolicyStopFence.ts",
        ": { ...fence, exemptRunOrdinals: [...fence.exemptRunOrdinals, runOrdinal] };",
        ": fence;",
      ],
    ],
    property: "retriedRunCanDelegate",
    steps: [
      "stopThread",
      "sendLaterMessage",
      "stopThread",
      "deliverInterrupt",
      "retryPreparation",
      "startPreparedRun",
    ],
  },
  {
    model: "tla/stop-retry.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/threadPolicyStopFence.ts",
        "exemptRunOrdinals: [],\n});",
        "exemptRunOrdinals: fence.exemptRunOrdinals,\n});",
      ],
    ],
    property: "stoppedWorkNeverStarts",
    steps: [
      "stopThread",
      "sendLaterMessage",
      "stopThread",
      "deliverInterrupt",
      "retryPreparation",
      "startPreparedRun",
      "delegateFromA",
      "completeRun",
      "stopThread",
      "startWorkOfA",
    ],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "next" : "notice";',
        'return "next";',
      ],
    ],
    property: "neverReadTwice",
    steps: ['send("a")', 'ask("a")', "failRun", 'requeue("a")', 'startNext("a")'],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        '"end" as "end" | undefined',
        'undefined as "end" | undefined',
      ],
    ],
    property: "checkpointNeverWaits",
    steps: ['send("a")', 'ask("a")', "restart"],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "next" : "notice";',
        'return item.steerUnsent ? "next" : "settled";',
      ],
    ],
    property: "checkpointNeverWaits",
    steps: ['send("a")', 'ask("a")', "failRun"],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerFollowUpRules.ts",
        '? "end" : undefined',
        "? undefined : undefined",
      ],
    ],
    property: "checkpointNeverWaits",
    steps: ['send("a")', 'ask("a")', "failRun"],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "stop":\n      return "notice";',
        'case "stop":\n      return "next";',
      ],
    ],
    property: "stoppedSteerIsNotResent",
    steps: ['send("a")', "stop", "restart", 'requeue("a")'],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      ["apps/server/src/orchestration-v2/queuePositions.ts", "+ (itemOrdinal", "- (itemOrdinal"],
    ],
    property: "steersKeepOrder",
    steps: ['send("a")', 'send("b")', "failRun", 'requeue("a")', 'requeue("b")', 'startNext("b")'],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "offer" : "notice";',
        'return "offer";',
      ],
    ],
    property: "neverReadTwice",
    steps: ['send("a")', 'ask("a")', 'retryEffect("a")', 'ask("a")'],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'item.status === "pending" &&\n    (item.inputIntent',
        "(item.inputIntent",
      ],
    ],
    property: "atMostOneNotice",
    steps: ['send("a")', "stop", 'ask("a")'],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "stop":\n      return "notice";',
        'case "stop":\n      return "read";',
      ],
    ],
    property: "neverLostSilently",
    steps: ['send("a")', "stop"],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "archive":\n      return "notice";',
        'case "archive":\n      return "read";',
      ],
    ],
    property: "neverLostSilently",
    steps: ['send("a")', "archive"],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'failure.deliveryUnknown ? "unknown"',
        'failure.deliveryUnknown ? "refused"',
      ],
    ],
    property: "neverReadTwice",
    steps: [
      'send("a")',
      'ask("a")',
      'loseReply("a")',
      'followUp("a")',
      "failRun",
      'startNext("a")',
    ],
  },
  {
    model: "apps/server/src/orchestration-v2/twoSteers.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "next" : "notice";',
        'return item.steerUnsent ? "next" : "read";',
      ],
    ],
    property: "neverLostSilently",
    steps: ['send("a")', 'ask("a")', "failRun"],
  },
  {
    model: "tla/secret-ref-upgrade.tla.ts",
    edits: [
      [
        "apps/server/src/secrets/secretRefRules.ts",
        "(removed: boolean) => removed;",
        "(removed: boolean) => true;",
      ],
    ],
    property: "deliveredAtMostOnce",
    steps: ["answerValue", "restart", "consume(FALSE)", "consume(FALSE)"],
  },
  {
    model: "tla/secret-ref-upgrade.tla.ts",
    edits: [
      [
        "apps/server/src/secrets/secretRefRules.ts",
        "=> ref.stored && !ref.holdsValue;",
        "=> false;",
      ],
    ],
    property: "deliveredAtMostOnce",
    steps: ["approve", "publishLegacyFile", "restart", "retryFile"],
  },
  {
    model: "tla/secret-ref-upgrade.tla.ts",
    edits: [
      [
        "apps/server/src/secrets/secretRefRules.ts",
        "=> !entry.holdsValue && !entry.deliveredEarlier;",
        "=> false;",
      ],
    ],
    property: "deliveredAtMostOnce",
    steps: ["approve", "publishLegacyFile", "restart", "sweep(FALSE)", "retryFile"],
  },
  {
    model: "tla/secret-ref-upgrade.tla.ts",
    edits: [
      [
        "apps/server/src/secrets/secretRefRules.ts",
        "(fileRemoved: boolean) => fileRemoved;",
        "(fileRemoved: boolean) => true;",
      ],
    ],
    property: "deliveredAtMostOnce",
    steps: ["approve", "publishLegacyFile", "restart", "sweep(FALSE)", "retryFile"],
  },
  {
    model: "tla/secret-ref-upgrade.tla.ts",
    edits: [
      [
        "apps/server/src/secrets/secretRefRules.ts",
        'entry.kind === "value" || !entry.starting',
        'entry.kind === "value"',
      ],
    ],
    property: "liveApprovalHasMarker",
    steps: ["approve", "sweep(TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        "return { item: current, notice: false };",
        "return { item, notice: false };",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "replace(0)", "requeue(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        "return run.active && run.activeAttemptId",
        "return run.activeAttemptId",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,FALSE)", "replace(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'if (failure.unsent) return "refused";',
        'return "refused";',
      ],
    ],
    property: "neverSentTwice",
    steps: [
      "begin",
      "send(0)",
      "offer(0)",
      "transmit(0)",
      "lostReply(0)",
      "codexTurnCompleted(FALSE)",
      "startNext(0)",
    ],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return event.status === "cancelled" ? "stop" : "read";',
        'return event.status === "cancelled" ? "stop" : undefined;',
      ],
    ],
    property: "noNoticeAfterReportedRead",
    steps: ["begin", "send(0)", "replace(0)", "reportedRead(0)", "requestStop"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "next" : "notice";',
        'return item.steerUnsent ? "next" : "read";',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "replace(0)", "codexTurnCompleted(FALSE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return item.steerUnsent ? "next" : "notice";',
        'return "next";',
      ],
    ],
    property: "neverSentTwice",
    steps: ["begin", "send(0)", "replace(0)", "codexTurnCompleted(FALSE)", "startNext(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "stop":\n      return "notice";',
        'case "stop":\n      return "settled";',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "requestStop"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "archive":\n      return "notice";',
        'case "archive":\n      return "settled";',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "archiveOrDelete"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'PROCESS_LOSS_SIGNAL = "end" as',
        "PROCESS_LOSS_SIGNAL = undefined as",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "replace(0)", "restartOrQuit(FALSE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'case "refused":\n      return "next";',
        'case "refused":\n      return "read";',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,FALSE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'if (!isPendingSteer(item)) return "settled";',
        "",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,TRUE)", "agentReads(0)", "receipt(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'status: "cancelled" as const }, notice: true',
        'status: "cancelled" as const }, notice: false',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        "return `turn-item:unconfirmed-steer:${input.messageId}`;",
        "return `turn-item:unconfirmed-steer:${input.messageId}:${input.now}`;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,TRUE)", "lateFailure(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'status: "cancelled" as const }, notice: true',
        'status: "pending" as const }, notice: true',
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return input.status === "interrupted"\n    ? input.workspaceType === "worktree" &&\n        !input.started &&\n        input.preparationStatus === "interrupted"\n    : input.failed;',
        'return input.status === "interrupted" || input.failed;',
      ],
    ],
    property: "neverSentTwice",
    steps: ["begin", "requestStop", "retry"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return status === "running" || possiblySent;',
        "return false;",
      ],
    ],
    property: "typedRecoveryEvidence",
    steps: ["oldServerStartsTyped(TRUE)", "upgradeRecovers"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return input.attemptCount === 0 ? "refused" : "unknown";',
        "return undefined;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,FALSE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return signal !== "end" || !sourceActive;',
        "return true;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "replace(0)", "staleFollowUp(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return dropped?.includes(messageId) ? ("refused" as const) : signal;',
        "return signal;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "replace(0)", "dropReplacement(0)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        "return turn.runAttemptId === activeAttemptId;",
        "return turn.runAttemptId !== null;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAccepts(0,FALSE)", "startNext(0)", "restartOrQuit(TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        "return recordsSteersBeforeCompletion && (status",
        "return (status",
      ],
    ],
    property: "neverSentTwice",
    steps: [
      "begin",
      "send(0)",
      "offer(0)",
      "transmit(0)",
      "accept(0)",
      "codexTurnCompleted(FALSE)",
      "startNext(0)",
    ],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return recordsSteersBeforeCompletion && (status === "completed" || status === "failed");',
        "return false;",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "send(0)", "offer(0)", "transmit(0)", "accept(0)", "codexTurnCompleted(TRUE)"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'return status === "running" || possiblySent;',
        'return status === "running";',
      ],
    ],
    property: "typedRecoveryEvidence",
    steps: ["oldServerStartsTyped(TRUE)", "oldServerQuits", "upgradeRecovers"],
  },
  {
    model: "apps/server/src/orchestration-v2/steerDelivery.tla.ts",
    edits: [
      [
        "apps/server/src/orchestration-v2/steerDeliveryDecisions.ts",
        'match.statusIn(["cancelled"]),',
        "match.statusIn([]),",
      ],
    ],
    property: "accountedFor",
    steps: ["begin", "oldServerAcceptsThenQuits(0)"],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codeSearchChoice.ts",
        "return before.symmetricDifference(after).union(replaced);",
        "return replaced;",
      ],
    ],
    property: "choiceStaysWithItsSource",
    steps: [
      'install("local",TRUE)',
      "forget",
      "activate",
      "succeed",
      "choose",
      "uninstall",
      "forget",
      "activate",
    ],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codeSearchChoice.ts",
        "return before.symmetricDifference(after).union(replaced);",
        "return before.symmetricDifference(after);",
      ],
    ],
    property: "choiceStaysWithItsSource",
    steps: [
      'install("local",TRUE)',
      "forget",
      "activate",
      "succeed",
      "choose",
      'install("registry",FALSE)',
      "forget",
      "activate",
    ],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      ["apps/server/src/plugins/codeSearchChoice.ts", "return from !== to;", "return false;"],
    ],
    property: "choiceStaysWithItsSource",
    steps: [
      'install("local",TRUE)',
      "forget",
      "activate",
      "succeed",
      "choose",
      'install("registry",FALSE)',
      "forget",
      "activate",
    ],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codeSearchChoice.ts",
        "return enabled === true && supports;",
        "return true;",
      ],
    ],
    property: "onlyCodePluginsAreChosen",
    steps: ['install("local",FALSE)', "forget", "activate", "succeed", "choose"],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codeSearchChoice.ts",
        "return notice ? { value, notice } : { value };",
        "return { value };",
      ],
    ],
    property: "clearingIsNeverSilent",
    steps: [
      'install("local",TRUE)',
      "forget",
      "activate",
      "succeed",
      "choose",
      'install("registry",FALSE)',
      "forget",
      "activate",
      "succeed",
    ],
  },
  {
    model: "apps/server/src/plugins/codeSearchChoice.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/codeSearchChoice.ts",
        "return notice ? `${problem} ${notice}` : problem;",
        "return problem;",
      ],
    ],
    property: "clearingIsNeverSilent",
    steps: [
      'install("local",TRUE)',
      "forget",
      "activate",
      "succeed",
      "choose",
      'install("registry",FALSE)',
      "forget",
      "fail",
    ],
  },
  {
    model: "apps/server/src/mcp/toolkits/projectCode/worktreePage.tla.ts",
    edits: [
      [
        "apps/server/src/mcp/toolkits/projectCode/worktreePage.ts",
        "offset + Math.min(limit, MAX_PAGE)",
        "offset + limit",
      ],
    ],
    property: "neverMoreThanAsked",
    steps: ["openListing(33)", "readPage(33)"],
  },
  {
    model: "apps/server/src/mcp/toolkits/projectCode/worktreePage.tla.ts",
    edits: [
      [
        "apps/server/src/mcp/toolkits/projectCode/worktreePage.ts",
        "nextOffset: end < total ? end : null",
        "nextOffset: null",
      ],
    ],
    property: "endsOnlyWhenAllAreListed",
    steps: ["openListing(3)", "readPage(1)"],
  },
  {
    model: "apps/server/src/mcp/toolkits/projectCode/worktreePage.tla.ts",
    edits: [
      [
        "apps/server/src/mcp/toolkits/projectCode/worktreePage.ts",
        "nextOffset: end < total ? end : null",
        "nextOffset: end < total ? end + 1 : null",
      ],
    ],
    property: "noRowTwiceOrSkipped",
    steps: ["openListing(3)", "readPage(1)", "readPage(1)"],
  },
  {
    model: "apps/server/src/mcp/toolkits/projectCode/worktreePage.tla.ts",
    edits: [
      [
        "apps/server/src/mcp/toolkits/projectCode/worktreePage.ts",
        "nextOffset: end < total ? end : null",
        "nextOffset: end < total ? offset : null",
      ],
    ],
    property: "everyPageMovesOn",
    steps: ["openListing(3)", "readPage(1)"],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [
      [
        "apps/server/package.json",
        '"build": "pnpm --filter @t3tools/web run build && ',
        '"build": "',
      ],
    ],
    property: "serverHasWeb",
    steps: ["buildServer"],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [
      ["apps/desktop/package.json", '"build": "pnpm --filter t3 run build && ', '"build": "'],
    ],
    property: "desktopHasServer",
    steps: ['buildDesktop("build")'],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [
      [
        "apps/desktop/package.json",
        '"dev:electron": "pnpm --filter t3 run build && ',
        '"dev:electron": "',
      ],
    ],
    property: "desktopHasServer",
    steps: ['buildDesktop("dev:electron")'],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [
      [
        "apps/marketing/package.json",
        '"build": "pnpm --filter @t3tools/docs run build && ',
        '"build": "',
      ],
    ],
    property: "marketingHasDocs",
    steps: ["buildMarketing"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsPageRules.ts",
        '  if (!permitted) return { ok: false, code: "forbidden" };\n',
        "",
      ],
    ],
    property: "noWriteWithoutGrant",
    steps: ["revoke", "setOnEnvironmentPage"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsPageRules.ts",
        'if (typeof canonical !== "object") return stored === canonical;',
        'if (typeof canonical !== "object") return true;',
      ],
    ],
    property: "everyConfirmedWriteWasKept",
    steps: ["setOnEnvironmentPage", "serverDrops"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsPageRules.ts",
        "const key = extensionSettingKey(pageId, field.id, projectId);",
        "const key = extensionSettingKey(pageId, field.id, null);",
      ],
    ],
    property: "projectPageLeavesTheEnvironment",
    steps: ["setOnProjectPage", "serverKeeps"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsPageRules.ts",
        "for (const id of projectId ? [projectId, null] : [null])",
        "for (const id of projectId ? [null, projectId] : [null])",
      ],
    ],
    property: "pagesShowWhatApplies",
    steps: ["setOnProjectPage", "otherClientSavesEnvironment", "serverKeeps"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/featureScopeRules.ts",
        '    owner.projectId !== null && "projectId" in scope && scope.projectId === owner.projectId;',
        '    owner.projectId !== null || "projectId" in scope;',
      ],
    ],
    property: "noReadOutsideThePagesScope",
    steps: ["environmentPageReadsAProject"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsPage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsPageRules.ts",
        ' && !pageId.slice(pluginId.length + 1).includes("/")',
        "",
      ],
    ],
    property: "opensOnlyItsOwnPluginsPages",
    steps: ["pageOpensAnotherPluginsPage"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/requestLedger.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/requestLedger.ts",
        "entry.page === request.page && ",
        "",
      ],
    ],
    property: "answersReachTheirOwnPage",
    steps: ["pageRequests", "pageReloads", "pageRequests", "handlerSettles(0)"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/requestLedger.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/requestLedger.ts",
        "entry.page !== request.page || ",
        "",
      ],
    ],
    property: "pendingRequestStaysOwed",
    steps: ["pageRequests", "pageReloads", "pageRequests", "handlerSettles(0)"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/requestLedger.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/requestLedger.ts",
        "page: ledger.page + 1, open: []",
        "page: ledger.page + 1, open: ledger.open",
      ],
    ],
    property: "ownRequestIsNeverRefused",
    steps: ["pageRequests", "pageReloads", "pageRequests"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/requestLedger.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/requestLedger.ts",
        "page: ledger.page + 1,",
        "page: ledger.page,",
      ],
    ],
    property: "answersReachTheirOwnPage",
    steps: ["pageRequests", "pageReloads", "pageRequests", "handlerSettles(0)"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "state.canEdit && revisionCurrent(state, expectedRevision)",
        "state.canEdit",
      ],
    ],
    property: "keepsWhatTheUserTyped",
    steps: ["start", "userTypes", "pageEdits"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "(state: NativeComposerState) => state.compactionAvailable;",
        "(_state: NativeComposerState) => true;",
      ],
    ],
    property: "compactsOnlyWhenIdle",
    steps: ["start", "threadGoesBusy", "pageCompacts"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "(model) => model.instanceId === choice.instanceId && model.model === choice.model,",
        "() => true,",
      ],
    ],
    property: "choosesOnlyListedModels",
    steps: ["start", "pageChoosesModel(FALSE)"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "  if (request.implementsPlanId !== undefined && request.implementsPlanId !== state.proposedPlanId)\n    return null;\n",
        "",
      ],
    ],
    property: "implementsOnlyTheActivePlan",
    steps: ["start", "threadProposesAgain", "pageImplementsPlan(FALSE)"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "if (request.newThread !== undefined && !state.canStartNewThread) return null;",
        "",
      ],
    ],
    property: "opensThreadsOnlyInItsProject",
    steps: ["start", "projectRemoved", "pageOpensThread"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        '(input.preference || input.interactionMode === "plan")',
        "true",
      ],
    ],
    property: "entersPlanOnlyWhenOptedIn",
    steps: ["start", "pageEntersPlan"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "if (settled || composer === null) return false;",
        "if (composer === null) return false;",
      ],
    ],
    property: "noEditAfterResult",
    steps: ["start", "pageReports", "pageEdits"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/commandRun.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "export const takesCommandResult = (settled: boolean) => !settled;",
        "export const takesCommandResult = (_settled: boolean) => true;",
      ],
    ],
    property: "reportsOnce",
    steps: ["start", "pageReports", "pageReports"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerIntent.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/intentRules.ts",
        '  if (input.selection === "loading") return true;\n',
        "",
      ],
    ],
    property: "neverSendsUnchecked",
    steps: ["pluginHasHooks", "userSends"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerIntent.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/intentRules.ts",
        'if (answer === "failed" || answer === "timeout")',
        'if (answer === "timeout")',
      ],
    ],
    property: "failsClosed",
    steps: ["userSends", "pageFails"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerIntent.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/intentRules.ts",
        "export const takesIntentAnswer = (settled: boolean) => !settled;",
        "export const takesIntentAnswer = (_settled: boolean) => true;",
      ],
    ],
    property: "sendsOnce",
    steps: ["userSends", "pageAllows", "pageAllows"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerIntent.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/intentRules.ts",
        "release.pluginId === hook.pluginId && release.releaseId === hook.releaseId,",
        "false,",
      ],
    ],
    property: "neverSendsUnchecked",
    steps: ["pluginHasHooks", "selectionLoads", "userSends"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerIntent.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/intentRules.ts",
        " && input.textNow === input.textAtSend",
        "",
      ],
    ],
    property: "neverSendsAStaleDraft",
    steps: ["userSends", "userTypes", "pageAllows"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerContext.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/contextRules.ts",
        'input.answer === "prepared" && input.live',
        "input.live",
      ],
    ],
    property: "neverSendsUnprepared",
    steps: ["userSends", "pageRefuses"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerContext.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/contextRules.ts",
        " &&\n        live.generation === pin.generation,",
        ",",
      ],
    ],
    property: "neverSendsAfterAReload",
    steps: ["userSends", "releaseReloads", "pagePrepares"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerContext.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/contextRules.ts",
        "  preparedFrom === draftNow;",
        "  preparedFrom.length >= 0 && draftNow.length >= 0;",
      ],
    ],
    property: "receiptsMatchTheDraft",
    steps: ["userSends", "userEditsContext", "pagePrepares"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerContext.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/contextRules.ts",
        "export const takesContextAnswer = (settled: boolean) => !settled;",
        "export const takesContextAnswer = (_settled: boolean) => true;",
      ],
    ],
    property: "sendsOnce",
    steps: ["userSends", "pagePrepares", "pagePrepares"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerSurface.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        '    case "composer.replaceText":\n      return composer.canEdit;',
        '    case "composer.replaceText":\n      return true;',
      ],
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "state.canEdit && revisionCurrent(state, expectedRevision)",
        "revisionCurrent(state, expectedRevision)",
      ],
    ],
    property: "neverEditsALockedDraft",
    steps: ["draftLocks", "pageEdits"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        "  return sectionOffers(readNow(), action);",
        "  return readNow() !== undefined;",
      ],
    ],
    property: "retriesOnlyWithAccessAndAfterAFailure",
    steps: ["clientSends", "accessRevoked", "pageAsksRetry", "clientHandles", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        "return body.canRetry && plugin.startup?.status",
        "return plugin.startup?.status",
      ],
    ],
    property: "retriesOnlyWithAccessAndAfterAFailure",
    steps: ["accessRevoked", "clientSends", "pageAsksRetry", "clientHandles", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        " && plugin.startup.canRetry;",
        ";",
      ],
    ],
    property: "retriesOnlyWithAccessAndAfterAFailure",
    steps: ["pluginNeedsRestart", "clientSends", "pageAsksRetry", "clientHandles", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/startup.ts",
        "canRetry: plugin.startup.canRetry",
        "canRetry: true",
      ],
    ],
    property: "retriesOnlyWithAccessAndAfterAFailure",
    steps: ["pluginNeedsRestart", "clientSends", "pageAsksRetry", "clientHandles", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/startup.ts",
        "canRetry: input.canRetry",
        "canRetry: true",
      ],
    ],
    property: "retriesOnlyWithAccessAndAfterAFailure",
    steps: ["accessRevoked", "clientSends", "pageAsksRetry", "clientHandles", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        "  if (gate.asking || gate.declined.has(promptKey(action))) return false;",
        "  if (gate.declined.has(promptKey(action))) return false;",
      ],
    ],
    property: "asksOneQuestionAtATime",
    steps: ["clientSends", "pageAsksRetry", "clientHandles", "pageAsksRetry", "clientHandles"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/settingsSection.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        "  if (gate.asking || gate.declined.has(promptKey(action))) return false;",
        "  if (gate.asking) return false;",
      ],
    ],
    property: "neverAsksAgainAfterDecline",
    steps: [
      "clientSends",
      "pageAsksRetry",
      "clientHandles",
      "pageAsksRetry",
      "userDeclines",
      "clientHandles",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginCatalog/pluginAccounts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/settingsSectionRules.ts",
        "(body.active && !body.needsSetup && body.connectable.some(named))",
        "body.connectable.some(named)",
      ],
    ],
    property: "opensOnlyAccountsItMayConnect",
    steps: ["clientSends", "pageAsksToConnect", "clientHandles"],
  },
  {
    model: "packages/client-runtime/src/pluginCatalog/pluginAccounts.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/accountsRules.ts",
        "  const connectable = canChange\n",
        "  const connectable = true\n",
      ],
    ],
    property: "opensOnlyAccountsItMayConnect",
    steps: [
      "accessRevoked",
      "optionsFinished",
      "clientSends",
      "pageAsksToConnect",
      "clientHandles",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginCatalog/nativeInputAccess.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/nativeInputAccessRules.ts",
        "    canGrant &&\n",
        "",
      ],
    ],
    property: "widensOnlyWithGrantAndPlugin",
    steps: ["grantRevoked", "screenReads", "userEnables"],
  },
  {
    model: "packages/client-runtime/src/pluginCatalog/nativeInputAccess.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginCatalog/nativeInputAccessRules.ts",
        '    plugin !== "disabled"\n',
        "    true\n",
      ],
    ],
    property: "widensOnlyWithGrantAndPlugin",
    steps: ["pluginDisabled", "screenReads", "userEnables"],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        "    !message.scheduledTaskId &&\n",
        "",
      ],
    ],
    property: "runsOnlyAfterAPersonWroteIntoTheRun",
    steps: ['accessChanges("full")', 'send("schedule","start")', 'agentObserves("plain")'],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        '    (message.creationSource === "web" || message.creationSource === "mobile") &&\n',
        "",
      ],
    ],
    property: "runsOnlyAfterAPersonWroteIntoTheRun",
    steps: ['accessChanges("full")', 'send("client","start")', 'agentObserves("plain")'],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        'return commandType === "message.dispatch" && isPersonsMessage(message);',
        "return isPersonsMessage(message);",
      ],
    ],
    property: "aStopHoldsUntilThePersonWritesAgain",
    steps: [
      'send("person","start")',
      'accessChanges("full")',
      "messageIsWrittenAgain",
      'agentObserves("steering")',
    ],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        "return held && isPersonsMessage(message);",
        "return isPersonsMessage(message);",
      ],
    ],
    property: "aStopHoldsUntilThePersonWritesAgain",
    steps: [
      "personQueues",
      'accessChanges("full")',
      "queuedIsSteered",
      'agentObserves("steering")',
    ],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        "return held && isPersonsMessage(message);",
        "return held;",
      ],
    ],
    property: "runsOnlyAfterAPersonWroteIntoTheRun",
    steps: [
      'accessChanges("full")',
      "personQueues",
      "agentRewritesQueued",
      "queuedIsSteered",
      'agentObserves("steering")',
    ],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        "return opened === undefined || declared?.includes(opened) === true;",
        "return true;",
      ],
    ],
    property: "aPluginThatDeclaresNothingIsGatedAsBefore",
    steps: ['accessChanges("full")', 'send("person","steer")', 'agentObserves("plain")'],
  },
  {
    model: "apps/server/src/plugins/nativeInputRequests.tla.ts",
    edits: [
      [
        "apps/server/src/plugins/nativeInputRequestDecisions.ts",
        "return opened === undefined || declared?.includes(opened) === true;",
        'return declared?.includes(opened ?? "steer") === true;',
      ],
    ],
    property: "thePersonsRunStaysOpenToEveryPlugin",
    steps: ['accessChanges("full")', 'send("person","start")', 'agentObserves("plain")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerSurface.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        '    case "composer.openModelPicker":\n      return composer.canEdit;',
        '    case "composer.openModelPicker":\n      return true;',
      ],
    ],
    property: "neverChangesALockedDraft",
    steps: ["draftLocks", "pageOpensModelPicker"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/composerSurface.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        '    case "composer.runContextAction":\n      return composer.canEdit;',
        '    case "composer.runContextAction":\n      return true;',
      ],
    ],
    property: "neverChangesALockedDraft",
    steps: ["draftLocks", "pageRunsContextAction"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/contextPick.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/contextRules.ts",
        "input.draftKeyAtStart === input.draftKeyNow && ",
        "",
      ],
    ],
    property: "neverInsertsIntoAMovedOrLockedDraft",
    steps: ["pickStarts", "userSwitchesDraft", "pickLands"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/contextPick.tla.ts",
    edits: [
      ["packages/client-runtime/src/pluginRuntime/contextRules.ts", " && input.canEditNow", ""],
    ],
    property: "neverInsertsIntoAMovedOrLockedDraft",
    steps: ["pickStarts", "draftLocks", "pickLands"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/draftThumbnails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/hostThumbnails.ts",
        "input.draftKeyAtStart === input.draftKeyNow && ",
        "",
      ],
    ],
    property: "neverKeepsAStaleThumbnail",
    steps: ["renderStarts", "userSwitchesDraft", "renderFinishes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/draftThumbnails.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/hostThumbnails.ts",
        " && input.attachedNow.includes(input.attachmentId)",
        "",
      ],
    ],
    property: "neverKeepsAStaleThumbnail",
    steps: ["renderStarts", "userRemovesImage", "renderFinishes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/sheetPresentation.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "export const sheetMayOpen = (showing: boolean) => !showing;",
        "export const sheetMayOpen = (showing: boolean) => true || showing;",
      ],
    ],
    property: "opensOnceForAnOpenComposer",
    steps: ["asksForSheet", "frame", "asksForSheet"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/sheetPresentation.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/commandRules.ts",
        "input.stillOpening && (!input.hadEditor || input.hasEditor)",
        "input.stillOpening && input.hasEditor",
      ],
    ],
    property: "opensOnceForAnOpenComposer",
    steps: ["pageDrawsComposer", "asksForSheet", "frame"],
  },
  {
    model: "packages/client-runtime/src/storageCleanup.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/storageCleanupRules.ts",
        "  state.canRun && state.hasRules && !state.running;",
        "  state.hasRules && !state.running;",
      ],
    ],
    property: "runsOnlyWhenAllowedAndAlone",
    steps: ["accessRevoked", "userPresses", "userConfirms"],
  },
  {
    model: "packages/client-runtime/src/storageCleanup.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/storageCleanupRules.ts",
        "  state.canRun && state.hasRules && !state.running;",
        "  state.canRun && state.hasRules;",
      ],
    ],
    property: "runsOnlyWhenAllowedAndAlone",
    steps: ["userPresses", "userConfirms", "userPresses", "userConfirms"],
  },
  {
    model: "packages/client-runtime/src/worktreeLayout.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/worktreeLayoutRules.ts",
        " && check.current === check.shown;",
        ";",
      ],
    ],
    property: "approvesOnlyWhatTheUserRead",
    steps: ["userPressesApprove", "fileChanges", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/worktreeLayout.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/worktreeLayoutRules.ts",
        "  check.canApprove && !check.denied && check.current",
        "  !check.denied && check.current",
      ],
    ],
    property: "approvesOnlyWhatTheUserRead",
    steps: ["accessRevoked", "userPressesApprove", "userAgrees"],
  },
  {
    model: "packages/client-runtime/src/projectActions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/projectActionsRules.ts",
        "    : saved !== undefined && JSON.stringify(saved) === JSON.stringify(input.opened);",
        "    : saved !== undefined;",
      ],
    ],
    property: "neverOverwritesAnotherSave",
    steps: ["userOpensEditor", "otherClientSaves", "userSaves"],
  },
  {
    model: "packages/client-runtime/src/projectActions.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/projectActionsRules.ts",
        "  if (!input.canWrite) return false;\n",
        "",
      ],
    ],
    property: "neverOverwritesAnotherSave",
    steps: ["accessRevoked", "userOpensEditor", "userSaves"],
  },
  {
    model: "packages/client-runtime/src/snoozePresets.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/snoozePresetRules.ts",
        "  if (index === -1) return null;",
        "  if (index === -1) return next === null ? current : [...current, next];",
      ],
    ],
    property: "neverBringsBackARemovedOption",
    steps: ["userOpensOption", "otherDeviceRemovesIt", "userChangesIt"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "projectId is VisitedProjectId => projectId !== conversation.projectId;",
        "projectId is VisitedProjectId => true;",
      ],
    ],
    property: "returnAlwaysWorks",
    steps: ["historyRestoresAVisit"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  a.environmentId === b.environmentId && a.projectId === b.projectId;",
        "  a.projectId === b.projectId;",
      ],
    ],
    property: "anotherMachineChangesNothing",
    steps: ['userOpens("p")', "farProjectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "        location.stand.conversation.environmentId === place.environmentId\n",
        "        true\n",
      ],
    ],
    property: "opensWhatWasAsked",
    steps: ["userOpensResult", 'userOpens("far")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "beside !== null && samePlace(beside, place)",
        "beside !== null",
      ],
    ],
    property: "opensWhatWasAsked",
    steps: ['userPicksThread("a")', 'userOpens("q")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      if (placeOf(location)?.environmentId !== event.conversation.environmentId) return NOWHERE;\n",
        "",
      ],
    ],
    property: "aThreadChoiceNeverOpensAnotherWorld",
    steps: ['userPicksThread("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  location.on === "conversation" ? location.size : size;',
        "  size;",
      ],
    ],
    property: "onlyTheUserResizes",
    steps: ["userOpensResult", 'userResizes("full")', 'userPicksThread("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'if (conversation.kind !== "draft" || conversation.draftId !== event.draftId) return location;',
        'if (conversation.kind !== "draft") return location;',
      ],
    ],
    property: "dockNeedsAConversation",
    steps: ['userOpens("p")', 'userPicksThread("draft")', "otherDraftIsSent"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "stand: standIn(sent, openPlace(location).projectId)",
        "stand: home(sent)",
      ],
    ],
    property: "aTripLeadsElsewhere",
    steps: [
      'userOpens("p")',
      'userPicksThread("draft")',
      'userOpens("q")',
      'userTravels("p")',
      "draftIsSent",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'location.on === "conversation" && location.stand.at === "home"\n',
        'location.on === "conversation"\n',
      ],
    ],
    property: "onlyTravelLeavesAProject",
    steps: ["historyRestoresAVisit", "userClosesResult"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "event.to === openPlace(location).projectId ? null : { id: event.trip, to: event.to }",
        "{ id: event.trip, to: event.to }",
      ],
    ],
    property: "aTripLeadsElsewhere",
    steps: ['userOpens("p")', 'userTravels("p")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      if (location.trip.id !== event.trip) return location;\n",
        "",
      ],
    ],
    property: "noStaleArrival",
    steps: ['userOpens("p")', 'userTravels("p")', 'userTravels("q")', 'hostAnswers("older",TRUE)'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'location.on === "nothing" || location.trip?.id !== event.trip) return location;',
        'location.on === "nothing") return location;',
      ],
    ],
    property: "anOldAnswerKeepsTheNewTrip",
    steps: ['userOpens("p")', 'userTravels("p")', 'userTravels("q")', 'hostAnswers("older",FALSE)'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return conversation.kind === "thread" && conversation.threadId === event.threadId\n',
        'return conversation.kind === "thread"\n',
      ],
    ],
    property: "onlyTheChatsOwnRequestDocks",
    steps: ["userOpensResult", 'userResizes("full")', 'userOpensRequest("b")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      if (!sameConversation(location.stand.conversation, event.conversation)) return location;\n",
        "",
      ],
    ],
    property: "anotherThreadsEndChangesNothing",
    steps: ["userOpensResult", 'threadIsDeleted("b")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return location.size === "docked" ? NOWHERE : onProject(openPlace(location));',
        "return onProject(openPlace(location));",
      ],
    ],
    property: "onlyTheUserResizes",
    steps: ["userOpensResult", 'threadIsDeleted("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return location.size === "docked" ? NOWHERE : onProject(openPlace(location));',
        'return location.size === "docked" ? location : onProject(openPlace(location));',
      ],
    ],
    property: "dockNeedsAConversation",
    steps: ["userOpensResult", 'threadIsDeleted("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "        if (samePlace(stand.conversation, event.place)) return NOWHERE;\n",
        "",
      ],
    ],
    property: "dockNeedsAConversation",
    steps: ['userOpens("p")', 'userPicksThread("b")', "projectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "        if (samePlace(openPlace(location), event.place))\n          return inProject(location, stand.conversation.projectId);\n",
        "",
      ],
    ],
    property: "everyProjectIsListed",
    steps: ["historyRestoresAVisit", "projectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      } else if (samePlace(location.place, event.place)) return NOWHERE;\n",
        "      }\n",
      ],
    ],
    property: "everyProjectIsListed",
    steps: ['userOpens("q")', "projectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      return withoutTripTo(location, event.place);\n    case",
        "      return location;\n    case",
      ],
    ],
    property: "everyProjectIsListed",
    steps: ['userOpens("p")', 'userTravels("q")', "projectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return location.on === "nothing" ? location : withoutTripTo(location, event.place);',
        "return location;",
      ],
    ],
    property: "noStaleArrival",
    steps: [
      'userOpens("p")',
      'userTravels("q")',
      "projectIsReplaced",
      'hostAnswers("newest",TRUE)',
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '    case "hide":\n    case "revoke":\n    case "renew":\n      return withoutTrip(location);',
        '    case "hide":\n    case "revoke":\n    case "renew":\n      return location;',
      ],
    ],
    property: "noStaleArrival",
    steps: [
      'userOpens("p")',
      'userTravels("q")',
      'viewIsHiddenOrRevoked("revoke")',
      'hostAnswers("newest",TRUE)',
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  return { at: trip?.to === thread.projectId ? "returning" : "elsewhere", thread };',
        '  return { at: "elsewhere", thread };',
      ],
    ],
    property: "returnAlwaysWorks",
    steps: ["historyRestoresAVisit"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (stand.at === "home") return { at: "here"',
        '  if (true) return { at: "here"',
      ],
    ],
    property: "returnAlwaysWorks",
    steps: ["historyRestoresAVisit"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'projectId: stand.at === "visit" ? stand.projectId : stand.conversation.projectId',
        "projectId: stand.conversation.projectId",
      ],
    ],
    property: "returnAlwaysWorks",
    steps: ["historyRestoresAVisit"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (access.denied) return "withdrawn";\n',
        "",
      ],
    ],
    property: "whatItSaysIsTrue",
    steps: ["userOpens", "hostRevokes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (access.session === null) return access.grants === null ? "loading" : "reconnecting";\n',
        "",
      ],
    ],
    property: "whatItSaysIsTrue",
    steps: ["userOpens", "serverStops"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (access.release !== "running") return access.release;\n',
        "",
      ],
    ],
    property: "whatItSaysIsTrue",
    steps: ["userOpens", "pluginIsTurnedOff"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return stopped ? "stopped" : "live";',
        'return "live";',
      ],
    ],
    property: "whatItSaysIsTrue",
    steps: ["userOpens", "pluginCrashes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        " || (!isGone(from) && isGone(to))",
        "",
      ],
    ],
    property: "lostAccessEndsTheScene",
    steps: ["userOpens", "pluginIsTurnedOff"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'release === "off" || release === "updated"',
        'release === "off"',
      ],
    ],
    property: "lostAccessEndsTheScene",
    steps: ["userOpens", "serverStops", 'serverStarts("other")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'release === "off" || release === "updated"',
        'release !== "running"',
      ],
    ],
    property: "aRestartKeepsTheScene",
    steps: ["userOpens", "serverStops", 'serverStarts("same")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "event.scene === stage.scene ? { ...stage, stopped: true } : stage",
        "{ ...stage, stopped: true }",
      ],
    ],
    property: "onlyItsOwnCrashStopsAScene",
    steps: ["userOpens", "pluginIsTurnedOff", "endedSceneReportsACrash"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '(event.type === "retry" || event.type === "renew")',
        'event.type === "retry"',
      ],
    ],
    property: "whatItSaysIsTrue",
    steps: [
      "userOpens",
      "pluginCrashes",
      "serverStops",
      'serverStarts("same")',
      "pluginHasStarted",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '(event.type === "retry" || event.type === "renew")',
        'event.type === "renew"',
      ],
    ],
    property: "tryingAgainStartsAnotherScene",
    steps: ["userOpens", "pluginCrashes", "userTriesAgain"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCondition.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'stage.is !== "live" || stage.stopped',
        'stage.is !== "live"',
      ],
    ],
    property: "aStoppedViewHasNoClient",
    steps: ["userOpens", "pluginCrashes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewFaceRules.ts",
        '    case "reconnected":\n      return page === "failed" ? again(faces, face) : faces;',
        '    case "reconnected":\n      return faces;',
      ],
    ],
    property: "aReconnectLoadsAFailedWorld",
    steps: ["userOpens", "pageFails", "phoneReconnects"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewFaceRules.ts",
        "again(faces, face) : faces",
        'again(faces, "world") : faces',
      ],
    ],
    property: "aListInUseStays",
    steps: ["userOpens", "userUsesTheList", "pageFails", "phoneReconnects", "pageDraws"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (stand.at === "home") return { at: "here"',
        '  if (true) return { at: "here"',
      ],
    ],
    property: "toolsNeedTheThreadHere",
    steps: ['userOpens("p")', "slotAppears", 'viewTravels("q")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'if (event.type === "expire") return stage.is === "held" ? endScene(stage) : stage;',
        'if (event.type === "expire") return endScene(stage);',
      ],
    ],
    property: "theSceneIsKept",
    steps: ['userOpens("p")', "slotAppears", "holdRunsOut"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'if (event.type === "expire") return stage.is === "held" ? endScene(stage) : stage;',
        'if (event.type === "expire") return stage;',
      ],
    ],
    property: "aHeldSceneCanEnd",
    steps: ['userOpens("p")', "slotAppears", "slotGoes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '(stage.is === "live" && event.type !== "hide")',
        '(stage.is === "live")',
      ],
    ],
    property: "aSceneRunsOnlyInASlot",
    steps: ['userOpens("p")', "slotAppears", "slotGoes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'const shown = event.type === "show" || (stage.is === "live" && event.type !== "hide");',
        "const shown = true;",
      ],
    ],
    property: "aSceneRunsOnlyInASlot",
    steps: ['userOpens("p")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (event.type === "revoke") return endScene(stage);\n',
        "",
      ],
    ],
    property: "aRevokedSceneEnds",
    steps: ['userOpens("p")', "slotAppears", "accessChanges"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "return shown && place !== null ? startScene(kept, place) : kept;",
        "return place !== null ? startScene(kept, place) : kept;",
      ],
    ],
    property: "aSceneRunsOnlyInASlot",
    steps: ['userOpens("p")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (place === null) return { ...kept, is: "held" };',
        "  if (place === null) return endScene(kept);",
      ],
    ],
    property: "theSceneIsKept",
    steps: ['userOpens("p")', "slotAppears", "userCloses"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  if (kept.place.environmentId !== place.environmentId)\n    return shown ? startScene(kept, place) : endScene(kept);\n",
        "",
      ],
    ],
    property: "aSceneStaysOnItsMachine",
    steps: ['userOpens("p")', "slotAppears", "userOpensAnotherMachine"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "    return shown ? startScene(kept, place) : endScene(kept);\n",
        "    return startScene(kept, place);\n",
      ],
    ],
    property: "aSceneRunsOnlyInASlot",
    steps: ['userOpens("p")', "slotAppears", "slotGoes", "userOpensAnotherMachine"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };",
        "  return { ...kept, is, place };",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: ['userOpens("p")', "slotAppears", "pluginAsks", 'projectIsReplaced("p")', "answerComes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };",
        "  if (samePlace(kept.place, place)) return { ...kept, is };",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: ['userOpens("p")', "slotAppears", "pluginAsks", 'projectIsReplaced("p")', "answerComes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };",
        "  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };\n  if (shown) return startScene(kept, place);",
      ],
    ],
    property: "theSceneIsKept",
    steps: ['userOpens("p")', "slotAppears", 'viewTravels("q")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'event.type === "projectReplaced" && samePlace(event.place, place)',
        'event.type === "projectReplaced"',
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: ['userOpens("p")', "slotAppears", "pluginAsks", 'projectIsReplaced("q")', "answerComes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'stage.is === "held" ? endScene(stage) : stage;',
        'stage.is === "held" ? EMPTY_STAGE : stage;',
      ],
    ],
    property: "oneScene",
    steps: ['userOpens("p")', "slotAppears", "slotGoes", "holdRunsOut", "slotAppears"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  if (samePlace(kept.place, place) && !replaced) return { ...kept, is };",
        "  return { ...kept, is };",
      ],
    ],
    property: "theSceneShowsThePlace",
    steps: ['userOpens("p")', "slotAppears", 'viewTravels("q")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "? withConversation(event.size, home(beside))",
        '? withConversation("docked", home(beside))',
      ],
    ],
    property: "aPhoneIsAlwaysFull",
    steps: ["runsOnAPhone", 'userPicksThread("a")', 'userOpens("p")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return location.size === "docked" ? NOWHERE : onProject(openPlace(location));',
        'return location.size === "docked" ? NOWHERE : location;',
      ],
    ],
    property: "aFullViewKeepsTheChatsConversation",
    steps: ["runsOnAPhone", "userOpensResult", 'threadIsDeleted("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "return inProject(location, location.trip.to);",
        'return { ...inProject(location, location.trip.to), size: "full" };',
      ],
    ],
    property: "travelKeepsPlacementAndTheHand",
    steps: ["userOpensResult", 'userTravels("q")', 'hostAnswers("newest",TRUE)'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "? { ...location, size: event.size } : location;",
        "? withConversation(event.size, home(location.stand.conversation)) : location;",
      ],
    ],
    property: "resizingMovesNothing",
    steps: ["historyRestoresAVisit", 'userResizes("full")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "      return withConversation(sizeOr(location, event.size), home(event.conversation));",
        '      return withConversation(sizeOr(location, event.size), home(event.conversation, handOf(location).at === "here" ? handOf(location).resultKey : null));',
      ],
    ],
    property: "aResultNeedsItsThread",
    steps: ["userOpensResult", 'userPicksThread("b")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (stage.is !== "live" || stage.stopped) return null;',
        '  if (stage.is === "none") return null;',
      ],
    ],
    property: "toolsNeedTheThreadHere",
    steps: ['userOpens("p")', "slotAppears", "slotGoes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "asked.stay === now.stay && asked.threadId === now.threadId",
        "asked.threadId === now.threadId",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: ['userOpens("p")', "slotAppears", "pluginAsks", 'projectIsReplaced("p")', "answerComes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "asked.stay === now.stay && asked.threadId === now.threadId",
        "asked.stay === now.stay",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: ['userOpens("p")', "slotAppears", "pluginAsks", "userPicksOtherThread", "answerComes"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  if (stand.conversation.kind === "draft") return { at: "none" };\n',
        "",
      ],
    ],
    property: "aDraftIsNotInHand",
    steps: ['userOpens("p")', 'userPicksThread("draft")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  return samePlace({ environmentId, projectId: location.trip.to }, place)\n    ? withoutTrip(location)\n    : location;",
        "  return withoutTrip(location);",
      ],
    ],
    property: "anotherMachineChangesNothing",
    steps: ['userOpens("p")', 'userTravels("q")', "farProjectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return location.on === "nothing" ? location : withoutTripTo(location, event.place);',
        "return withoutTrip(location);",
      ],
    ],
    property: "anotherProjectKeepsTheTrip",
    steps: ['userOpens("q")', 'userTravels("p")', "projectIsReplaced"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'threadId: hand.at === "here" ? hand.thread.threadId : null',
        'threadId: hand.at !== "none" ? hand.thread.threadId : null',
      ],
    ],
    property: "toolsNeedTheThreadHere",
    steps: ['userOpens("p")', "slotAppears", 'viewTravels("q")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "shown.scene === next.scene",
        "shown.place.stay === next.place.stay",
      ],
    ],
    property: "noStandChangeIsAMount",
    steps: ["userOpens", "phoneReconnects"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "asked !== undefined && admitsAnswer(asked, viewOwner(now))",
        "asked !== undefined",
      ],
    ],
    property: "noCallRunsInALaterPlace",
    steps: ["userOpens", 'userPicksThread("b")', "pluginAsks", "hostHearsTheCall"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        'threadId: hand.at === "here" ? hand.thread.threadId : null',
        'threadId: hand.at !== "none" ? hand.thread.threadId : null',
      ],
    ],
    property: "thePageStandsWhereTheHostDoes",
    steps: ["userOpens", 'viewLeaves("q")', "tripEnds(TRUE)", "accessChanges"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "    scope.environmentId === view.environmentId &&\n",
        "",
      ],
    ],
    property: "theWorkShownIsTheThreadsOwn",
    steps: ["userOpens", 'threadWorks("far")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "    scope.projectId === hand.thread.projectId &&\n",
        "",
      ],
    ],
    property: "theWorkShownIsTheThreadsOwn",
    steps: ["userOpens", 'threadWorks("moved")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "    scope.projectId === hand.thread.projectId &&\n    scope.threadId === hand.thread.threadId\n",
        "    scope.projectId === hand.thread.projectId\n",
      ],
    ],
    property: "theWorkShownIsTheThreadsOwn",
    steps: ["userOpens", 'threadWorks("b")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        '  return hand.at === "here" &&\n',
        '  return hand.at !== "none" &&\n',
      ],
    ],
    property: "theWorkShownIsTheThreadsOwn",
    steps: ["userOpens", 'viewLeaves("q")', "tripEnds(TRUE)", "accessChanges", 'threadWorks("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "{ environmentId, scene }",
        "{ environmentId, place }",
      ],
      [
        "packages/client-runtime/src/pluginRuntime/screenViewBridgeRules.ts",
        "|${scene}|",
        "|${place.stay}|",
      ],
    ],
    property: "aViewUpdateNeverChangesTheWebView",
    steps: ["userOpens", "phoneReconnects"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewFaceRules.ts",
        'return face === "list" ? faces : { ...faces, face: "list" };',
        "return faces;",
      ],
    ],
    property: "theListIsAtMostOneActionAway",
    steps: ["userOpens", "pageDraws"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewFaceRules.ts",
        'return page === "loading" && face !== "list" ? { ...faces, face: "list" } : faces;',
        "return faces;",
      ],
    ],
    property: "aListInUseStays",
    steps: ["userOpens", "userUsesTheList", "pageDraws"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewFaceRules.ts",
        'page === "ready" && face !== "list"',
        'face !== "list"',
      ],
    ],
    property: "onlyADrawnWorldShows",
    steps: [],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        '  stage.is === "live" || location.on === "nothing"\n    ? stage',
        '  stage.is !== "none" || location.on === "nothing"\n    ? stage',
      ],
    ],
    property: "aSceneRunsOnlyInASlot",
    steps: ['userOpens("p")', "slotAppears", "viewClosesInItsSlot", 'userOpens("p")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "  a.session === b.session &&\n",
        "",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: [
      'userOpens("p")',
      "slotAppears",
      "pluginAsks",
      'phoneAccessChanges("session")',
      "answerComes",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return event.type === "renew" ? startStay(stage) : stage;',
        "return stage;",
      ],
    ],
    property: "onlyCurrentAnswersAreShown",
    steps: [
      'userOpens("p")',
      "slotAppears",
      "pluginAsks",
      'phoneAccessChanges("session")',
      "answerComes",
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "(from.grants !== null && from.grants !== to.grants)",
        "false",
      ],
    ],
    property: "aRevokedSceneEnds",
    steps: ['userOpens("p")', "slotAppears", 'phoneAccessChanges("grants")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'type: replaced ? "revoke" : "renew"',
        'type: "revoke"',
      ],
    ],
    property: "theSceneIsKept",
    steps: ['userOpens("p")', "slotAppears", 'phoneAccessChanges("session")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        'return event.type === "renew" ? startStay(stage) : stage;',
        "return stage;",
      ],
    ],
    property: "aReconnectIsAnotherStay",
    steps: ["userOpens", "phoneReconnects"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        " || thread.archivedAt !== null",
        "",
      ],
    ],
    property: "aGoneThreadIsLetGo",
    steps: ["userOpensResult", 'threadIsArchived("a")'],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewCalls.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "asked.stay === now.stay && asked.threadId === now.threadId",
        "asked.stay === now.stay",
      ],
    ],
    property: "aKeptActionOpensNothing",
    steps: ["userOpens", "pluginKeepsItsActions", 'userPicksThread("b")', "pluginCallsAKeptAction"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "!generations.has(projectId) || generations",
        "generations.has(projectId) && generations",
      ],
    ],
    property: "everyProjectIsListed",
    steps: ['userOpens("q")', "projectIsRemoved"],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "generations.get(projectId) !== generation",
        "false",
      ],
    ],
    property: "noStaleArrival",
    steps: [
      'userOpens("p")',
      'userTravels("q")',
      "projectIsReplaced",
      'hostAnswers("newest",TRUE)',
    ],
  },
  {
    model: "packages/client-runtime/src/pluginRuntime/screenViewResult.tla.ts",
    edits: [
      [
        "packages/client-runtime/src/pluginRuntime/screenViewRules.ts",
        "asked.stay === now.stay && asked.threadId === now.threadId",
        "asked.stay === now.stay",
      ],
    ],
    property: "onlyItsOwnThreadClosesAResult",
    steps: [
      "userOpens",
      'userOpensResult("a")',
      "pluginKeepsClose",
      'userOpensResult("b")',
      "pluginCloses",
    ],
  },
];

// Models whose state space needs more than the defaults below.
export const limits: Readonly<Record<string, Partial<CheckLimits>>> = {
  "apps/desktop/src/backend/DesktopBackendPort.tla.ts": { maxStoredValues: 4_000_000 },
  "apps/desktop/src/backend/DesktopOwnServer.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/plugins/codeSearchChoice.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/orchestration-v2/pluginWake.tla.ts": { maxStoredValues: 1_500_000 },
  "apps/server/src/orchestration-v2/stepSaver.tla.ts": { maxStoredValues: 2_000_000 },
  "apps/server/src/orchestration-v2/steerDelivery.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/orchestration-v2/twoSteers.tla.ts": { maxStoredValues: 2_000_000 },
  "packages/client-runtime/src/pluginRuntime/screenViewBridge.tla.ts": {
    maxStoredValues: 2_000_000,
  },
  "packages/client-runtime/src/pluginRuntime/screenViewFaces.tla.ts": {
    maxStoredValues: 1_000_000,
  },
  "packages/client-runtime/src/pluginRuntime/screenViewStage.tla.ts": {
    maxStoredValues: 2_000_000,
  },
  "packages/client-runtime/src/pluginRuntime/screenViewTravel.tla.ts": { maxStoredValues: 500_000 },
  "tla/linked-items-arrangement.tla.ts": { maxStoredValues: 1_500_000 },
};

interface CheckLimits {
  readonly maxSetSize: number;
  readonly maxStoredValues: number;
  readonly maxHeapObjects: number;
}

const DEFAULT_LIMITS: CheckLimits = {
  maxSetSize: 5000,
  maxStoredValues: 200_000,
  maxHeapObjects: 10_000,
};

export const root = NodePath.resolve(import.meta.dirname, "..");
const inRoot = (file: string) => NodePath.join(root, file);
export const read = (file: string) => NodeFS.readFileSync(inRoot(file), "utf8");

// Given any files, the checker reads only those, so it gets everything the model loads.
async function verify(model: string, changed: ReadonlyMap<string, string> = new Map()) {
  const files = new Map(
    [...modelInputs(root, [model])].map((file) => [inRoot(file), changed.get(file) ?? read(file)]),
  );
  const compiled = await compile({ source: read(model), fileName: inRoot(model), files });
  return check({
    ...compiled,
    ...DEFAULT_LIMITS,
    ...limits[model],
    workers: 1,
    onPrint: () => {},
  });
}

interface ModelCheck {
  readonly name: string;
  readonly cost: number;
  readonly run: () => Promise<void>;
}

const holds = (model: string): ModelCheck => ({
  name: `${model} holds`,
  // A model with a raised limit explores far more states than one without.
  cost: 1 + (limits[model]?.maxStoredValues ?? 0) / 100_000,
  run: async () => {
    const result = await verify(model);
    expect(result.status, model).toBe("success");
    expect(result.distinctStates).toBeGreaterThan(0);
  },
});

const failsOnceBroken = (guard: Guard): ModelCheck => ({
  name: `${guard.model} fails ${guard.property} once ${guard.edits
    .map(([file, from]) => `${NodePath.basename(file)} loses \`${from}\``)
    .join(", ")}`,
  cost: limits[guard.model] === undefined ? 1 : 2,
  run: async () => {
    const changed = new Map<string, string>();
    for (const [file, from, to] of guard.edits) {
      changed.set(file, (changed.get(file) ?? read(file)).replace(from, to));
    }
    const { violation } = await verify(guard.model, changed);
    expect(violation?.name).toBe(guard.property);
    expect(
      violation?.trace.slice(1).map((step) => step.label?.split(" line ")[0] ?? step.action),
    ).toEqual(guard.steps);
  },
});

/**
 * One of `shards` equal parts of every model check, so test files run them side by side. The
 * costliest go first, each to the lightest shard so far.
 */
export function modelChecks(models: ReadonlyArray<string>, shard: number, shards: number) {
  const all = [...models.map(holds), ...guards.map(failsOnceBroken)].toSorted(
    (left, right) => right.cost - left.cost || left.name.localeCompare(right.name),
  );
  const loads = Array.from({ length: shards }, () => 0);
  return all.filter((entry) => {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest] = loads[lightest]! + entry.cost;
    return lightest === shard - 1;
  });
}
