import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { check, compile } from "tla";

// Each rule this repository's models guard, with the shortest trace once its switches are off.
const guards = [
  {
    model: "agent-commands.tla.ts",
    off: ["PATH_FOLLOWS_SELECTION"],
    property: "runningPluginAnswersEveryAgent",
    steps: ["start", "startAgent", "activate(TRUE)", "callProgram"],
  },
  {
    model: "agent-commands.tla.ts",
    off: ["CLEARS_LEFTOVERS"],
    property: "stoppedPluginAnswersNobody",
    steps: [
      "start",
      "activate(TRUE)",
      "crash",
      "start",
      "startAgent",
      "activate(FALSE)",
      "callProgram",
    ],
  },
  {
    model: "agent-commands.tla.ts",
    off: ["REMOVES_ON_STOP"],
    property: "stoppedPluginAnswersNobody",
    steps: ["start", "startAgent", "activate(TRUE)", "stopPlugin", "callProgram"],
  },
  {
    model: "build-order.tla.ts",
    off: ["WEB_BEFORE_SERVER"],
    property: "serverHasWeb",
    steps: ["buildServer"],
  },
  {
    model: "build-order.tla.ts",
    off: ["SERVER_BEFORE_DESKTOP"],
    property: "desktopHasServer",
    steps: ["buildDesktop"],
  },
  {
    model: "build-order.tla.ts",
    off: ["DOCS_BEFORE_MARKETING"],
    property: "marketingHasDocs",
    steps: ["buildMarketing"],
  },
  {
    model: "codex-session-plugins.tla.ts",
    off: ["SETUP_BEFORE_THREADS"],
    property: "threadsSeeTheFinishedSetup",
    steps: ["startSession", "callPlugin", "startThread", "pluginWrites"],
  },
  {
    model: "codex-session-plugins.tla.ts",
    off: ["HOME_CHOICE_WINS"],
    property: "theUsersChoiceStays",
    steps: ["userTurnsOff", "startSession", "callPlugin", "pluginWrites"],
  },
  {
    model: "codex-session-plugins.tla.ts",
    off: ["WRITE_CHECKS_VERSION"],
    property: "theUsersChoiceStays",
    steps: ["startSession", "callPlugin", "userTurnsOff", "pluginWrites"],
  },
  {
    model: "codex-session-plugins.tla.ts",
    off: ["PEEKABOO_ALONE"],
    property: "oneToolControlsTheMac",
    steps: ["installPeekaboo", "startSession", "callPlugin", "pluginWrites"],
  },
  {
    model: "codex-session-plugins.tla.ts",
    off: ["REQUEST_ENDS_WITH_CALL"],
    property: "threadsSeeTheFinishedSetup",
    steps: ["startSession", "callPlugin", "callTimesOut", "startThread", "latePluginWrites"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_ACTS_PAST_LATER_WORK"],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_INTERRUPTS_SOURCE"],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_MARKS_SETTLED_SOURCE"],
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
    model: "delegated-stop.tla.ts",
    off: ["STOP_MARKS_REMOTE_SOURCE", "CLEANUP_MARKS_SETTLED_SOURCE"],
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
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_REQUIRES_SCOPE"],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["INTERRUPT_SPARES_LATER_STEERS"],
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
    model: "device-listing.tla.ts",
    off: ["COUNTS_DIRECT_LISTING"],
    property: "showsWhatEitherListingFound",
    steps: ["create", "list(FALSE,TRUE)"],
  },
  {
    model: "linked-items-arrangement.tla.ts",
    off: ["FAILURE_DROPS_ARRANGEMENT"],
    property: "failedViewsChangeNothing",
    steps: ['hide("outer","top")', 'fail("outer")', 'fail("inner")'],
  },
  {
    model: "linked-items-arrangement.tla.ts",
    off: ["HIDDEN_ROWS_ADD_UP"],
    property: "hiddenRowsStayHidden",
    steps: ['hide("outer","top")'],
  },
  {
    model: "linked-items-arrangement.tla.ts",
    off: ["KEEPS_STACKS_TOGETHER"],
    property: "stacksStayTogether",
    steps: ['putFirst("outer","top")'],
  },
  {
    model: "mobile-side-question.tla.ts",
    off: ["SAVE_KEEPS_UNSETTLED_QUESTION"],
    property: "closingTheAppKeepsQuestion",
    steps: ["send"],
  },
  {
    model: "mobile-side-question.tla.ts",
    off: ["QUESTION_GOES_FIRST"],
    property: "questionStaysPrivate",
    steps: ["send", "typeMore", "sendFails", "send"],
  },
  {
    model: "mobile-side-question.tla.ts",
    off: ["SIGN_OUT_TAKES_QUESTION"],
    property: "signedOutQuestionIsKept",
    steps: ["signOut"],
  },
  {
    model: "mobile-side-question.tla.ts",
    off: ["RETRY_ASKS_SERVER"],
    property: "unchangedQuestionRunsOnce",
    steps: ["send", "runOnServer", "sendFails", "send", "runOnServer"],
  },
  {
    model: "phone-plugin-actions.tla.ts",
    off: ["GUARD_WHEN_STARTING"],
    property: "oneChangeAtATime",
    steps: ['tap("uninstall")', 'tap("enable")', "answer(TRUE)"],
  },
  {
    model: "phone-plugin-actions.tla.ts",
    off: ["REFUSAL_REREADS"],
    property: "settledPageShowsTheAnswer",
    steps: ['tap("enable")', 'otherClient("absent")', "serverHandles", "settle"],
  },
  {
    model: "phone-plugin-actions.tla.ts",
    off: ["SUCCESS_REREADS"],
    property: "settledPageShowsTheAnswer",
    steps: ['tap("enable")', "serverHandles", "settle"],
  },
  {
    model: "phone-plugin-actions.tla.ts",
    off: ["RECONNECT_REREADS"],
    property: "connectedPageIsNotStale",
    steps: ['tap("enable")', "serverHandles", "disconnect", "reconnect"],
  },
  {
    model: "plugin-change.tla.ts",
    off: ["RETRY_KEEPS_ID"],
    property: "savesOnce",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgain", "serverRuns"],
  },
  {
    model: "plugin-change.tla.ts",
    off: ["RECEIPT_COMMITS_WITH_WRITE"],
    property: "savesOnce",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgain", "serverRuns"],
  },
  {
    model: "plugin-change.tla.ts",
    off: ["SERVER_REQUIRES_CONFIRMATION"],
    property: "savesOnlyWhatWasAgreed",
    steps: ["callUnconfirmed", "serverRuns"],
  },
  {
    model: "plugin-change.tla.ts",
    off: ["RETRY_STAYS_UNCERTAIN"],
    property: "saysNothingChangedOnlyThen",
    steps: ["press", "agree", "serverRuns", "connectionDrops", "tryAgainFails"],
  },
  {
    model: "plugin-offer.tla.ts",
    off: ["KEEPS_OLD_SETTING"],
    property: "offerIsNotLost",
    steps: ["startWithFeatureOn", "saveAnotherSetting"],
  },
  {
    model: "plugin-offer.tla.ts",
    off: ["READS_CATALOG_FIRST"],
    property: "offersOnlyWhatHelps",
    steps: ["startWithFeatureOn", "offer"],
  },
  {
    model: "plugin-offer.tla.ts",
    off: ["INSTALLED_IS_ANSWER"],
    property: "removedPluginStaysRemoved",
    steps: ["startWithFeatureOn", "publishPlugin", "readCatalog", "install", "uninstall", "offer"],
  },
  {
    model: "plugin-read-proof.tla.ts",
    off: ["PROVES_AFTER_READ"],
    property: "onlySendsWhatWasReadWithAccess",
    steps: ["askForBatch", "proveBefore", "revoke", "readBatch", "proveAfter"],
  },
  {
    model: "plugin-read-proof.tla.ts",
    off: ["FAILED_PROOF_SERVES_NO_READ"],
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
    model: "plugin-restart.tla.ts",
    off: ["REQUEST_RELAUNCHES_APP"],
    property: "restartAppliesChanges",
    steps: ["changePlugins", "pressRestart", "superviseStop"],
  },
  {
    model: "plugin-restart.tla.ts",
    off: ["BACKEND_USES_LAUNCH_SELECTION"],
    property: "windowAndBackendAgree",
    steps: ["changePlugins", "stopUnasked", "superviseStop"],
  },
  {
    model: "plugin-restart.tla.ts",
    off: ["HELD_UNTIL_RELAUNCH"],
    property: "windowAndBackendAgree",
    steps: ["allow", "stopUnasked", "superviseStop"],
  },
  {
    model: "plugin-restart.tla.ts",
    off: ["ONLY_REQUEST_RELAUNCHES"],
    property: "onlyARequestRelaunches",
    steps: ["stopUnasked", "superviseStop"],
  },
  {
    model: "plugin-restart.tla.ts",
    off: ["PAGE_SAVES_LAST"],
    property: "relaunchKeepsText",
    steps: ["pressRestart", "superviseStop", "type", "relaunch"],
  },
  {
    model: "plugin-screen.tla.ts",
    off: ["ANSWER_IS_KEYED"],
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
    model: "plugin-screen.tla.ts",
    off: ["REQUEST_NAMES_GENERATION"],
    property: "settledPageIsFromTheRunningPlugin",
    steps: ["open", "serverAnswers(0)", "restartPlugin", "answerArrives(0)"],
  },
  {
    model: "plugin-settings-page.tla.ts",
    off: ["CHECKS_PERMISSION_PER_WRITE"],
    property: "noWriteWithoutGrant",
    steps: ["revoke", "pageAsks", "clientWrites"],
  },
  {
    model: "plugin-settings-page.tla.ts",
    off: ["CONFIRMS_STORED_VALUE"],
    property: "pageShowsWhatTheServerKept",
    steps: ["pageAsks", "clientWrites", "serverDrops"],
  },
  {
    model: "plugin-turn.tla.ts",
    off: ["TURN_NAMES_PLAN"],
    property: "planIsImplementedOnce",
    steps: ["press", "otherClientImplements", "serverTakesFirstTurn"],
  },
  {
    model: "plugin-turn.tla.ts",
    off: ["REMOVES_ONLY_EMPTY"],
    property: "runningThreadIsKept",
    steps: ["press", "serverTakesFirstTurn", "openThreadFails"],
  },
  {
    model: "plugin-turn.tla.ts",
    off: ["REMOVES_EMPTY"],
    property: "noEmptyThreadIsLeft",
    steps: ["press", "otherClientImplements", "serverTakesFirstTurn", "finishRefused"],
  },
  {
    model: "search-folder-decisions.tla.ts",
    off: ["VERIFIES_KEPT_DECISIONS"],
    property: "neverNamesAnotherProjectsFolder",
    steps: ['search("a")', 'takeFolder("a")', "finish"],
  },
  {
    model: "secret-ref-upgrade.tla.ts",
    off: ["DELETE_BEFORE_DELIVERY"],
    property: "deliveredAtMostOnce",
    steps: ["answerValue", "restart", "consume(FALSE)", "consume(FALSE)"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_MARKS_CHILD"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,FALSE)", "restartServer", "resumeSource"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_HOLDS_QUEUE"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,TRUE)", "completeSource", "startQueued"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_CLOSES_WAKES"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(TRUE,FALSE)", "completeSource", "finishGrandchild"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["CLEANUP_SPARES_LATER_WORK"],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["RETRY_REOPENS"],
    property: "retriedRunCanDelegate",
    steps: ["commitStop(FALSE,FALSE)", "deliverInterrupt", "retrySource"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_LIFTS_LIMIT"],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_CANCELS_MARKER"],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_SPARES_LATER_RUNS"],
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
    model: "stop-retry.tla.ts",
    off: ["RETRY_NEEDS_ENDED_RUN"],
    property: "onlyAnEndedPreparationIsRetried",
    steps: ["retryPreparation"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["STOP_RAISES_LIMIT"],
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
    model: "stop-retry.tla.ts",
    off: ["RETRY_EXEMPTS_RUN"],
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
    model: "stop-retry.tla.ts",
    off: ["STOP_CLEARS_EXEMPTION"],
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
    model: "task-cancel.tla.ts",
    off: ["KEEPS_PERSONS_MESSAGES"],
    property: "personsMessageIsKept",
    steps: ["editOlder", "cancelTask"],
  },
  {
    model: "task-cancel.tla.ts",
    off: ["DETACHES_EVERY_KEPT_MESSAGE"],
    property: "keptMessageLeavesTheTask",
    steps: ["editOlder", "cancelTask", "runOlder"],
  },
  {
    model: "task-cancel.tla.ts",
    off: ["REMOVES_IN_COMMIT"],
    property: "cancelledTaskEnds",
    steps: ["cancelTask", "editNewer", "removeQueued"],
  },
];

async function verify(fileName: string, source: string, files = new Map<string, string>()) {
  const compiled = await compile({ source, fileName, files });
  return check({
    ...compiled,
    workers: 1,
    maxSetSize: 5000,
    maxStoredValues: 200_000,
    maxHeapObjects: 10_000,
    onPrint: () => {},
  });
}

const models = [...new Set(guards.map(({ model }) => model))];

it.effect("every model of this repository has a guarded rule", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("../tla/", import.meta.url));
    expect((yield* fs.readDirectory(root)).toSorted()).toEqual(models);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(models)("%s passes, and fails once a guarded rule is off", (file) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("../tla/", import.meta.url));
    const source = yield* fs.readFileString(path.join(root, file));
    const result = yield* Effect.promise(() => verify(file, source));
    expect(result.status, file).toBe("success");
    expect(result.distinctStates).toBeGreaterThan(0);
    for (const { off, property, steps } of guards.filter(({ model }) => model === file)) {
      const mutant = off.reduce((text, rule) => {
        const on = `const ${rule}: boolean = true;`;
        expect(text).toContain(on);
        return text.replace(on, `const ${rule}: boolean = false;`);
      }, source);
      const { violation } = yield* Effect.promise(() => verify(file, mutant));
      expect(violation?.name, off.join()).toBe(property);
      expect(
        violation?.trace.slice(1).map((step) => step.label?.split(" line ")[0] ?? step.action),
        off.join(),
      ).toEqual(steps);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a replaced session is released after its last wake", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(
      new URL("../apps/server/src/orchestration-v2/", import.meta.url),
    );
    const model = yield* fs.readFileString(path.join(root, "wakeDelivery.tla.ts"));
    const rules = yield* fs.readFileString(path.join(root, "wakeDelivery.ts"));
    const run = (source: string) =>
      Effect.promise(() =>
        verify("wakeDelivery.tla.ts", model, new Map([["wakeDelivery.ts", source]])),
      );
    const result = yield* run(rules);
    expect(result.status).toBe("success");
    expect(result.distinctStates).toBeGreaterThan(50);
    for (const removed of [
      'delivery === "text" || ',
      "run.endedUnstarted || ",
      " || run.session !== source",
    ]) {
      expect(rules).toContain(removed);
      const { violation } = yield* run(rules.replace(removed, ""));
      expect(violation?.name, removed).toBe("sourceIsReleased");
      expect(violation?.trace.map((step) => step.action)).toEqual(
        expect.arrayContaining(["finishWork", "dispatchWake", "endRun"]),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a reloaded plugin runtime page hears only its own answers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(
      new URL("../packages/client-runtime/src/pluginRuntime/", import.meta.url),
    );
    const model = yield* fs.readFileString(path.join(root, "requestLedger.tla.ts"));
    const rules = yield* fs.readFileString(path.join(root, "requestLedger.ts"));
    const run = (source: string) =>
      Effect.promise(() =>
        verify("requestLedger.tla.ts", model, new Map([["requestLedger.ts", source]])),
      );
    const result = yield* run(rules);
    expect(result.status).toBe("success");
    expect(result.distinctStates).toBeGreaterThan(5);
    for (const [from, to, property] of [
      ["entry.page === request.page && ", "", "answersReachTheirOwnPage"],
      ["entry.page !== request.page || ", "", "pendingRequestStaysOwed"],
      // A kept entry both refuses the new load's request and answers the old one into it.
      [
        "page: ledger.page + 1, open: []",
        "page: ledger.page + 1, open: ledger.open",
        "ownRequestIsNeverRefused answersReachTheirOwnPage",
      ],
      ["page: ledger.page + 1,", "page: ledger.page,", "answersReachTheirOwnPage"],
    ] as const) {
      expect(rules).toContain(from);
      const { violation } = yield* run(rules.replace(from, to));
      expect(property.split(" "), from).toContain(violation?.name);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
