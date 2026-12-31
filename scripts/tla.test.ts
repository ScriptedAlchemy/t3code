// oxlint-disable effecttsgo/node-builtin-import -- indexes every production import synchronously, as the shared model discovery in ci-changes.cjs does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "effect-rstest";
import { check, compile } from "tla";

import { listModels, modelInputs } from "../.github/scripts/ci-changes.cjs";

// Every `*.tla.ts` model imports the production code that makes its decisions. Each guard breaks
// one rule in that production code and names the property that must then fail, with its trace.
interface Guard {
  readonly model: string;
  /** [file, text found exactly once, replacement], applied to production code only. */
  readonly edits: ReadonlyArray<readonly [string, string, string]>;
  readonly property: string;
  readonly steps: ReadonlyArray<string>;
}

const guards: ReadonlyArray<Guard> = [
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
      ["apps/server/src/plugins/codexSessionDecisions.ts", "return !peekaboo;", "return true;"],
    ],
    property: "oneToolControlsTheMac",
    steps: ["installPeekaboo", "startSession", "callPlugin", "pluginWrites"],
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
        "apps/web/src/components/pullRequest/linkedItemsOrder.ts",
        "(chainRanks.get(left.chainKey) ?? 0) - (chainRanks.get(right.chainKey) ?? 0)",
        "rank(idOf(left)) - rank(idOf(right))",
      ],
    ],
    property: "stacksStayTogether",
    steps: ['putFirst("outer","top")'],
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
    model: "tla/build-order.tla.ts",
    edits: [["scripts/lib/build-order.ts", 'server: "web",', ""]],
    property: "serverHasWeb",
    steps: ["buildServer"],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [["scripts/lib/build-order.ts", 'desktop: "server",', ""]],
    property: "desktopHasServer",
    steps: ["buildDesktop"],
  },
  {
    model: "tla/build-order.tla.ts",
    edits: [["scripts/lib/build-order.ts", 'marketing: "docs",', ""]],
    property: "marketingHasDocs",
    steps: ["buildMarketing"],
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
];

// Models whose state space needs more than the defaults below.
const limits: Readonly<Record<string, Partial<CheckLimits>>> = {
  "apps/desktop/src/backend/DesktopBackendPort.tla.ts": { maxStoredValues: 4_000_000 },
  "apps/desktop/src/backend/DesktopOwnServer.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/plugins/codeSearchChoice.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/orchestration-v2/steerDelivery.tla.ts": { maxStoredValues: 1_000_000 },
  "apps/server/src/orchestration-v2/twoSteers.tla.ts": { maxStoredValues: 2_000_000 },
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

const root = NodePath.resolve(import.meta.dirname, "..");
const inRoot = (file: string) => NodePath.join(root, file);
const read = (file: string) => NodeFS.readFileSync(inRoot(file), "utf8");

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

const TEST_ONLY =
  /(\.(test|spec|browser\.test)\.[cm]?tsx?$)|(^|\/)(test|tests|testkit|__tests__|fixtures|testing)\//;
const SOURCE = /\.[cm]?tsx?$/;
const SKIPPED = new Set(["node_modules", "dist", "build", ".turbo", ".expo", "ios", "android"]);
const RULE_SWITCH = /^\s*const [A-Z][A-Z0-9_]*\s*:\s*boolean\s*=\s*(true|false)\s*;/m;

interface ImportClause {
  /** Repository-relative target, or undefined when it does not resolve to a file. */
  readonly target: string | undefined;
  /** Imported name -> local name, values only. */
  readonly names: ReadonlyMap<string, string>;
  /** Local name of `import * as`. */
  readonly namespace: string | undefined;
}

const IMPORT =
  /^\s*import\s+(type\s+)?(?:\*\s+as\s+(\w+)|\{([^}]*)\}|(\w+)(?:\s*,\s*\{([^}]*)\})?)\s+from\s+["']([^"']+)["']/gm;

function importClauses(
  file: string,
  source: string,
  resolve: (from: string, specifier: string) => string | undefined,
): ImportClause[] {
  const clauses: ImportClause[] = [];
  for (const match of source.matchAll(IMPORT)) {
    const [, typeOnly, namespace, braces, , defaultBraces, specifier] = match;
    if (typeOnly) continue;
    const names = new Map<string, string>();
    for (const part of (braces ?? defaultBraces ?? "").split(",")) {
      const entry = part.trim();
      if (!entry || entry.startsWith("type ")) continue;
      const [imported, local] = entry.split(/\s+as\s+/);
      names.set(imported!.trim(), (local ?? imported)!.trim());
    }
    clauses.push({ target: resolve(file, specifier!), names, namespace });
  }
  return clauses;
}

function stripImports(source: string) {
  return source.replace(IMPORT, "");
}

// A name read on its own or spread (`...name`), never as another value's property (`value.name`).
const NOT_A_PROPERTY = "(?<![\\w$]|(?<!\\.\\.)\\.)";

const uses = (source: string, local: string) =>
  new RegExp(`${NOT_A_PROPERTY}${local.replace(/\$/g, "\\$")}(?![\\w$])`).test(
    stripImports(source),
  );

/**
 * Why a model does not exercise production code, if it does not. `importers` lists the
 * production files that import a target, with the names each one uses from it.
 */
export function productionImportProblems(input: {
  readonly model: string;
  readonly source: string;
  readonly clauses: ReadonlyArray<ImportClause>;
  readonly usedByProduction: (target: string, name: string) => boolean;
}): string[] {
  const problems: string[] = [];
  const production = input.clauses.filter(
    (clause): clause is ImportClause & { target: string } =>
      clause.target !== undefined &&
      !clause.target.endsWith(".tla.ts") &&
      !TEST_ONLY.test(clause.target) &&
      (clause.names.size > 0 || clause.namespace !== undefined),
  );
  if (production.length === 0) problems.push(`${input.model} imports no production code`);
  for (const clause of input.clauses) {
    if (clause.target === undefined) continue;
    if (TEST_ONLY.test(clause.target) || clause.target.endsWith(".tla.ts")) {
      problems.push(`${input.model} imports ${clause.target}, which is not production code`);
    }
  }
  for (const clause of production) {
    const used = clause.namespace
      ? [
          ...new Set(
            [
              ...stripImports(input.source).matchAll(
                new RegExp(`${NOT_A_PROPERTY}${clause.namespace}\\.(\\w+)`, "g"),
              ),
            ].map((match) => match[1]!),
          ),
        ]
      : [];
    if (clause.namespace && used.length === 0) {
      problems.push(`${input.model} never uses ${clause.namespace} from ${clause.target}`);
    }
    const names: Array<readonly [string, string]> = [
      ...clause.names,
      ...used.map((name) => [name, `${clause.namespace}.${name}`] as const),
    ];
    for (const [imported, local] of names) {
      if (!clause.namespace && !uses(input.source, local)) {
        problems.push(`${input.model} never uses ${imported} from ${clause.target}`);
      }
      if (!input.usedByProduction(clause.target, imported)) {
        problems.push(`${imported} from ${clause.target} is not used by production code`);
      }
    }
  }
  if (RULE_SWITCH.test(input.source)) {
    problems.push(`${input.model} keeps its own rule switch; break the production rule instead`);
  }
  return problems;
}

function workspaceExports() {
  const packages = new Map<string, { dir: string; exports: Record<string, unknown> }>();
  for (const top of ["apps", "packages"]) {
    for (const name of NodeFS.readdirSync(inRoot(top))) {
      const manifest = inRoot(`${top}/${name}/package.json`);
      if (!NodeFS.existsSync(manifest)) continue;
      const json = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
      packages.set(json.name, { dir: `${top}/${name}`, exports: json.exports ?? {} });
    }
  }
  return packages;
}

function makeResolver() {
  const packages = workspaceExports();
  const existing = (file: string) => {
    for (const candidate of [file, `${file}.ts`, `${file}.tsx`, `${file}/index.ts`]) {
      if (NodeFS.existsSync(inRoot(candidate)) && NodeFS.statSync(inRoot(candidate)).isFile()) {
        return candidate;
      }
    }
    return undefined;
  };
  return (from: string, specifier: string): string | undefined => {
    if (specifier.startsWith(".")) {
      return existing(
        NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(from), specifier)),
      );
    }
    const match = /^(@t3tools\/[^/]+)(\/.*)?$/.exec(specifier);
    const pkg = match && packages.get(match[1]!);
    if (!pkg) return undefined;
    const entry = pkg.exports[`.${match[2] ?? ""}`];
    const target =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? ((entry as Record<string, unknown>).import ??
            (entry as Record<string, unknown>).default ??
            (entry as Record<string, unknown>).types)
          : undefined;
    return typeof target === "string"
      ? existing(NodePath.posix.join(pkg.dir, target))
      : existing(NodePath.posix.join(pkg.dir, "src", match[2] ?? "index"));
  };
}

function productionSources() {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(inRoot(dir), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (
        SOURCE.test(entry.name) &&
        !entry.name.endsWith(".tla.ts") &&
        !TEST_ONLY.test(file)
      ) {
        files.push(file);
      }
    }
  };
  for (const top of ["apps", "packages", "scripts"]) walk(top);
  return files;
}

function productionUse() {
  const resolve = makeResolver();
  const index = new Map<string, Set<string>>();
  for (const file of productionSources()) {
    const source = NodeFS.readFileSync(inRoot(file), "utf8");
    if (!source.includes("import")) continue;
    for (const clause of importClauses(file, source, resolve)) {
      if (clause.target === undefined) continue;
      const names = index.get(clause.target) ?? new Set<string>();
      for (const [imported, local] of clause.names) if (uses(source, local)) names.add(imported);
      if (clause.namespace) {
        for (const match of stripImports(source).matchAll(
          new RegExp(`${NOT_A_PROPERTY}${clause.namespace}\\.(\\w+)`, "g"),
        )) {
          names.add(match[1]!);
        }
      }
      index.set(clause.target, names);
    }
  }
  return {
    resolve,
    usedByProduction: (target: string, name: string) => index.get(target)?.has(name) === true,
  };
}

const models = listModels();
const inputs = modelInputs();

describe("models import production code", () => {
  const { resolve, usedByProduction } = productionUse();

  it.each(models)("%s exercises production code", (model) => {
    const source = read(model);
    expect(
      productionImportProblems({
        model,
        source,
        clauses: importClauses(model, source, resolve),
        usedByProduction,
      }),
    ).toEqual([]);
  });

  it("every model has a guard, and every guard breaks production code the model loads", () => {
    expect(models.filter((model) => !guards.some((guard) => guard.model === model))).toEqual([]);
    for (const guard of guards) {
      expect(models, guard.model).toContain(guard.model);
      for (const [file, from] of guard.edits) {
        expect(file.endsWith(".tla.ts"), `${guard.model} edits a model`).toBe(false);
        expect(inputs.has(file), `${guard.model} does not load ${file}`).toBe(true);
        expect(read(file).split(from).length - 1, `${file}: ${from}`).toBe(1);
      }
    }
  });

  it("rejects models that do not exercise production code", () => {
    const clause = (target: string | undefined, ...names: string[]): ImportClause => ({
      target,
      names: new Map(names.map((name) => [name, name])),
      namespace: undefined,
    });
    const problems = (source: string, clauses: ImportClause[], production = true) =>
      productionImportProblems({
        model: "tla/x.tla.ts",
        source,
        clauses,
        usedByProduction: () => production,
      });
    const body = "export function step() { decide(); }\n";
    expect(problems(body, [clause("apps/server/src/rule.ts", "decide")])).toEqual([]);
    // Spread calls count; a property of the same name does not.
    expect(
      problems("export const step = () => [...decide()];\n", [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual([]);
    expect(
      problems("export const step = (x) => x.decide();\n", [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual(["tla/x.tla.ts never uses decide from apps/server/src/rule.ts"]);
    // Nothing imported.
    expect(problems("let n = 0;\nexport const ok = () => n >= 0;\n", [])).toEqual([
      "tla/x.tla.ts imports no production code",
    ]);
    // A dummy import the model never calls.
    expect(problems("let n = 0;\n", [clause("apps/server/src/rule.ts", "decide")])).toEqual([
      "tla/x.tla.ts never uses decide from apps/server/src/rule.ts",
    ]);
    // A helper no shipped code calls.
    expect(problems(body, [clause("apps/server/src/rule.ts", "decide")], false)).toEqual([
      "decide from apps/server/src/rule.ts is not used by production code",
    ]);
    // A test-only replica.
    expect(problems(body, [clause("apps/server/src/rule.test.ts", "decide")])).toEqual([
      "tla/x.tla.ts imports no production code",
      "tla/x.tla.ts imports apps/server/src/rule.test.ts, which is not production code",
    ]);
    // The model keeps the rule itself.
    expect(
      problems(`const CHECKS: boolean = true;\n${body}`, [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual(["tla/x.tla.ts keeps its own rule switch; break the production rule instead"]);
  });

  it("selects the model check for a model and the production code it loads", async () => {
    const { decide, readWorkspace } = await import("../.github/scripts/ci-changes.cjs");
    const packages = readWorkspace();
    const selected = (file: string) =>
      decide([file], packages, false, inputs).affected.includes("@t3tools/scripts");
    for (const guard of guards) {
      expect(selected(guard.model), guard.model).toBe(true);
      for (const [file] of guard.edits) expect(selected(file), file).toBe(true);
    }
    // A package the model check does not read.
    expect(selected("apps/mobile-nitro/src/unrelated.ts")).toBe(false);
  });
});

describe("models hold, and fail once a production rule breaks", () => {
  it.each(models)("%s holds", async (model) => {
    const result = await verify(model);
    expect(result.status, model).toBe("success");
    expect(result.distinctStates).toBeGreaterThan(0);
  });

  it.each(guards.map((guard) => ({ ...guard, label: describeGuard(guard) })))(
    "$model fails $property once $label",
    async (guard) => {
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
  );
});

function describeGuard(guard: Guard) {
  return guard.edits
    .map(([file, from]) => `${NodePath.basename(file)} loses \`${from}\``)
    .join(", ");
}
