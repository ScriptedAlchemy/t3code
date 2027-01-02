import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@rstest/core";

import {
  advanceScreenView,
  CLOSED_SCREEN_VIEW,
  readScreenView,
  type ScreenView,
  screenViewAdmits,
} from "./screenView.ts";
import { offeredFace, OPENING_FACES, shownFace, turnFace } from "./screenViewFaceRules.ts";
import {
  reaccessScreenView,
  relistScreenView,
  routeScreenView,
  travelScreenView,
} from "./screenViewRoute.ts";
import {
  type Conversation,
  type ThreadConversation,
  threadIsGone,
  type ViewAccess,
  viewCondition,
  type ViewEvent,
  type ViewSize,
} from "./screenViewRules.ts";
import { viewConditionText } from "./screenViewStatus.ts";
import { createViewAccessAtom, underAccess, watchProjectList } from "./screenViewWatch.ts";

const here = EnvironmentId.make("here");
const P = { environmentId: here, projectId: ProjectId.make("p") };
const Q = { environmentId: here, projectId: ProjectId.make("q") };
const R = { environmentId: here, projectId: ProjectId.make("r") };
const FAR = { environmentId: EnvironmentId.make("far"), projectId: ProjectId.make("p") };
const inThread = (place: typeof P, id: string): ThreadConversation => ({
  ...place,
  kind: "thread",
  threadId: ThreadId.make(id),
});
const a = inThread(P, "a");
const b = inThread(Q, "b");
const far = inThread(FAR, "far");
const draft: Conversation = { ...P, kind: "draft", draftId: "draft" };

const after = (events: ReadonlyArray<ViewEvent>, view: ScreenView = CLOSED_SCREEN_VIEW) =>
  events.reduce(advanceScreenView, view);
const open = (
  place: typeof P,
  beside: Conversation | null = null,
  size: ViewSize = "docked",
): ViewEvent => ({ type: "open", place, beside, size });
const select = (conversation: Conversation): ViewEvent => ({
  type: "select",
  conversation,
  size: "docked",
});
const result: ViewEvent = {
  type: "showResult",
  conversation: a,
  resultKey: "decision",
  size: "docked",
};
const show: ViewEvent = { type: "show" };
const hide: ViewEvent = { type: "hide" };
const full: ViewEvent = { type: "resize", size: "full" };
const travel = (to: typeof P, trip = 1): ViewEvent[] => [
  { type: "go", to: to.projectId, trip },
  { type: "arrive", trip },
];

const docked = [open(P, a), show];
const fullThread = [...docked, full];
const project = [open(P), show];
const visiting = [...docked, ...travel(Q)];

/** What a user sees, such as "docked p here:a", and "moving" while a trip is checked. */
const seen = (view: ScreenView) => {
  const { place, placement, hand, movingTo } = readScreenView(view);
  if (place === null) return "closed";
  const machine = place.environmentId === here ? "" : `${place.environmentId}/`;
  const thread = hand.at === "none" ? "none" : `${hand.at}:${hand.thread.threadId}`;
  const shown = hand.at === "here" && hand.resultKey !== null ? ` ${hand.resultKey}` : "";
  const moving = movingTo === null ? "" : ` moving:${movingTo}`;
  return `${placement} ${machine}${place.projectId} ${thread}${shown}${moving}`;
};
const scene = ({ stage }: ScreenView) => (stage.is === "none" ? null : stage.scene);

type Row = readonly [
  step: string,
  from: ReadonlyArray<ViewEvent>,
  events: ReadonlyArray<ViewEvent>,
  seen: string,
  scene: "same" | "new" | "held" | "ended",
];

const rows: ReadonlyArray<Row> = [
  ["opens beside a thread of that project", [], [open(P, a), show], "docked p here:a", "new"],
  ["opens beside an unsent thread", [], [open(P, draft), show], "docked p none", "new"],
  ["opens full with no thread", [], [open(P), show], "full p none", "new"],
  ["opens another project full over a thread", [], [open(Q, a), show], "full q none", "new"],
  ["opens full on a phone", [], [open(P, a, "full"), show], "full p here:a", "new"],
  ["changes project from a menu, without a thread", project, [open(Q)], "full q none", "same"],
  ["visits from a menu, beside a thread", docked, [open(Q, a)], "docked q elsewhere:a", "same"],
  ["comes home from a menu", visiting, [open(P, a)], "docked p here:a", "same"],
  ["opens a project of another machine", docked, [open(FAR)], "full far/p none", "new"],
  ["goes full", docked, [full], "full p here:a", "same"],
  ["docks again", fullThread, [{ type: "resize", size: "docked" }], "docked p here:a", "same"],
  ["goes full during a visit", visiting, [full], "full q elsewhere:a", "same"],
  [
    "cannot dock without a thread",
    project,
    [{ type: "resize", size: "docked" }],
    "full p none",
    "same",
  ],
  ["follows the next thread", docked, [select(b)], "docked q here:b", "same"],
  ["stays full for the next thread", fullThread, [select(b)], "full q here:b", "same"],
  ["ends a visit with the next thread", visiting, [select(a)], "docked p here:a", "same"],
  [
    "docks beside the thread picked over a full project",
    project,
    [select(b)],
    "docked q here:b",
    "same",
  ],
  ["closes for a thread of another machine", docked, [select(far)], "closed", "held"],
  ["stays closed when a thread is picked", [], [select(a)], "closed", "ended"],
  [
    "fills the hand on the first send",
    [open(P, draft), show],
    [{ type: "firstSend", draftId: "draft", threadId: a.threadId }],
    "docked p here:a",
    "same",
  ],
  [
    "keeps the visit on the first send",
    [open(P, draft), show, ...travel(Q)],
    [{ type: "firstSend", draftId: "draft", threadId: a.threadId }],
    "docked q elsewhere:a",
    "same",
  ],
  [
    "ignores the first send of another draft",
    [open(P, draft), show],
    [{ type: "firstSend", draftId: "earlier", threadId: a.threadId }],
    "docked p none",
    "same",
  ],
  ["waits for a trip", docked, travel(Q).slice(0, 1), "docked p here:a moving:q", "same"],
  ["arrives on a visit", docked, travel(Q), "docked q elsewhere:a", "same"],
  ["arrives full without a thread", project, travel(Q), "full q none", "same"],
  [
    "starts the way home",
    visiting,
    travel(P, 2).slice(0, 1),
    "docked q returning:a moving:p",
    "same",
  ],
  ["returns", visiting, travel(P, 2), "docked p here:a", "same"],
  [
    "returns although another trip is under way",
    [...visiting, { type: "go", to: R.projectId, trip: 2 }],
    travel(P, 3),
    "docked p here:a",
    "same",
  ],
  [
    "stays after a refusal",
    docked,
    [travel(Q)[0]!, { type: "refuse", trip: 1 }],
    "docked p here:a",
    "same",
  ],
  [
    "drops the arrival of a superseded trip",
    docked,
    [travel(Q)[0]!, { type: "go", to: R.projectId, trip: 2 }, { type: "arrive", trip: 1 }],
    "docked p here:a moving:r",
    "same",
  ],
  [
    "drops an arrival after another thread was picked",
    docked,
    [travel(Q)[0]!, select(a), travel(Q)[1]!],
    "docked p here:a",
    "same",
  ],
  ["shows a result beside its thread", [], [result, show], "docked p here:a decision", "new"],
  ["shows a result and stays full", fullThread, [result], "full p here:a decision", "same"],
  ["ends a visit to show a result", visiting, [result], "docked p here:a decision", "same"],
  ["closes the result", [...docked, result], [{ type: "closeResult" }], "docked p here:a", "same"],
  [
    "leaves the result behind on a visit",
    [...docked, result],
    travel(Q),
    "docked q elsewhere:a",
    "same",
  ],
  [
    "restores a visit from history",
    docked,
    [{ type: "restore", conversation: a, visiting: Q.projectId, size: "docked" }],
    "docked q elsewhere:a",
    "same",
  ],
  [
    "restores home when the entry names no visit",
    visiting,
    [{ type: "restore", conversation: a, visiting: null, size: "docked" }],
    "docked p here:a",
    "same",
  ],
  [
    "docks to answer its own thread's request",
    fullThread,
    [{ type: "openRequest", threadId: a.threadId }],
    "docked p here:a",
    "same",
  ],
  [
    "stays full for another thread's request",
    fullThread,
    [{ type: "openRequest", threadId: b.threadId }],
    "full p here:a",
    "same",
  ],
  ["waits without a slot", docked, [hide], "docked p here:a", "held"],
  ["comes back to a slot", [...docked, hide], [show], "docked p here:a", "same"],
  [
    "ends once the hold runs out",
    [...docked, hide],
    [{ type: "expire" }],
    "docked p here:a",
    "ended",
  ],
  [
    "starts again after the hold ran out",
    [...docked, hide, { type: "expire" }],
    [show],
    "docked p here:a",
    "new",
  ],
  ["ignores a late timer on screen", docked, [{ type: "expire" }], "docked p here:a", "same"],
  ["closes and waits", docked, [{ type: "close" }], "closed", "held"],
  [
    "reopens the waiting scene",
    [...docked, { type: "close" }],
    [open(P, a), show],
    "docked p here:a",
    "same",
  ],
  [
    "reopens on another machine",
    [...docked, { type: "close" }],
    [open(FAR), show],
    "full far/p none",
    "new",
  ],
  ["keeps the scene over a new connection", docked, [{ type: "renew" }], "docked p here:a", "same"],
  ["starts again once access changes", docked, [{ type: "revoke" }], "docked p here:a", "new"],
  [
    "ends out of sight once access changes",
    [...docked, hide],
    [{ type: "revoke" }],
    "docked p here:a",
    "ended",
  ],
  [
    "goes home when the visited project goes",
    visiting,
    [{ type: "projectGone", place: Q }],
    "docked p here:a",
    "same",
  ],
  ["closes when its project goes", project, [{ type: "projectGone", place: P }], "closed", "held"],
  [
    "closes when its thread's project goes",
    visiting,
    [{ type: "projectGone", place: P }],
    "closed",
    "held",
  ],
  [
    "cancels a trip to a project that goes",
    docked,
    [travel(Q)[0]!, { type: "projectGone", place: Q }],
    "docked p here:a",
    "same",
  ],
  [
    "goes with its docked chat",
    docked,
    [{ type: "conversationGone", conversation: a }],
    "closed",
    "held",
  ],
  [
    "keeps the full project when its thread goes",
    fullThread,
    [{ type: "conversationGone", conversation: a }],
    "full p none",
    "same",
  ],
  [
    "ignores the end of another thread",
    docked,
    [{ type: "conversationGone", conversation: b }],
    "docked p here:a",
    "same",
  ],
];

describe("a plugin screen's live view", () => {
  it.each(rows)("%s", (_step, from, events, expected, kept) => {
    const before = after(from);
    const now = after(events, before);
    expect(seen(now)).toBe(expected);
    expect(now.stage.is).toBe(kept === "held" ? "held" : kept === "ended" ? "none" : "live");
    if (kept === "same" || kept === "held") expect(scene(now)).toBe(scene(before));
    if (kept === "new") expect(scene(now)).not.toBe(scene(before));
  });

  it("drops an answer once its stay or its thread is over, and not before", () => {
    const view = after(docked);
    const asked = readScreenView(view).client!;
    expect(asked).toMatchObject({ projectId: "p", threadId: "a" });
    const admits = (...events: ViewEvent[]) => screenViewAdmits(after(events, view), asked);
    expect(admits(full)).toBe(true);
    expect(admits(hide, show)).toBe(true);
    expect(admits(hide)).toBe(false);
    expect(admits(...travel(Q))).toBe(false);
    expect(admits(...travel(Q), ...travel(P, 2))).toBe(false);
    expect(admits(select(inThread(P, "other")))).toBe(false);
    expect(admits({ type: "projectReplaced", place: P })).toBe(false);
    expect(admits({ type: "projectReplaced", place: Q })).toBe(true);
    expect(admits({ type: "revoke" })).toBe(false);
    expect(admits({ type: "renew" })).toBe(false);
    // Nor once the view comes back to the same place after it closed out of sight.
    expect(admits({ type: "close" }, { type: "renew" }, open(P, a), show)).toBe(false);
  });

  it("lets go of a thread that is deleted or archived, and of no other", () => {
    const thread = { deletedAt: null, archivedAt: null };
    expect(threadIsGone(false, thread)).toBe(false);
    expect(threadIsGone(false, null)).toBe(false);
    expect(threadIsGone(true, null)).toBe(true);
    expect(threadIsGone(false, { ...thread, archivedAt: "now" })).toBe(true);
    expect(threadIsGone(false, { ...thread, deletedAt: "now" })).toBe(true);
  });

  it("hears of every listed project: where it stands, its way home and where a trip leads", () => {
    const listed = (id: string, root = `/${id}`, archivedAt: string | null = null) => ({
      environmentId: here,
      id: ProjectId.make(id),
      title: id,
      workspaceRoot: root,
      createdAt: "2027-01-01T00:00:00.000Z",
      archivedAt,
    });
    const all = [listed("p"), listed("q"), listed("r")];
    const relisted = (from: ReadonlyArray<ViewEvent>, projects: typeof all) => {
      let current = all;
      let view = after(from);
      let changed = () => {};
      const stop = watchProjectList({
        environmentId: here,
        readProjects: () => current,
        subscribe: (listener) => {
          changed = listener;
          return () => {};
        },
        send: (event) => (view = advanceScreenView(view, event)),
      });
      current = projects;
      changed();
      stop();
      return view;
    };
    const stay = (view: ScreenView) => readScreenView(view).client?.stay;
    expect(seen(relisted(visiting, [all[0]!, all[2]!]))).toBe("docked p here:a");
    expect(seen(relisted(visiting, [all[1]!, all[2]!]))).toBe("closed");
    expect(seen(relisted(docked, [listed("p", "/p", "now"), all[1]!]))).toBe("closed");
    const leaving = [...docked, travel(Q)[0]!];
    expect(seen(relisted(leaving, [all[0]!, all[2]!]))).toBe("docked p here:a");
    expect(seen(relisted(leaving, [all[0]!, listed("q", "/other"), all[2]!]))).toBe(
      "docked p here:a",
    );
    expect(seen(relisted(leaving, [all[0]!, all[1]!]))).toBe("docked p here:a moving:q");
    const moved = relisted(docked, [listed("p", "/other"), all[1]!, all[2]!]);
    expect([seen(moved), scene(moved)]).toEqual(["docked p here:a", scene(after(docked))]);
    expect(stay(moved)).not.toBe(stay(after(docked)));
    expect(stay(relisted(docked, [all[0]!, listed("q", "/other"), all[2]!]))).toBe(
      stay(after(docked)),
    );
  });

  it("gives the plugin thread access only while the thread is here", () => {
    const access = (events: ReadonlyArray<ViewEvent>) => readScreenView(after(events)).client;
    expect(access(docked)?.threadId).toBe("a");
    expect(access(visiting)).toMatchObject({ projectId: "q", threadId: null });
    expect(access([open(P, draft), show])).toMatchObject({ projectId: "p", threadId: null });
    expect(access([open(P, a)])).toBeNull();
  });
});

describe("a phone's route to a screen view", () => {
  const opened = routeScreenView(CLOSED_SCREEN_VIEW, { ...P, threadId: a.threadId });

  it("opens with the route's thread in hand, or none, and always full", () => {
    expect([seen(opened), scene(opened)]).toEqual(["full p here:a", 1]);
    expect(seen(routeScreenView(CLOSED_SCREEN_VIEW, P))).toBe("full p none");
    const withResult = { ...P, threadId: a.threadId, resultKey: "decision" };
    expect(seen(routeScreenView(CLOSED_SCREEN_VIEW, withResult))).toBe("full p here:a decision");
  });

  it("moves the same scene to another thread, project or result, and starts one elsewhere", () => {
    const moved = [
      [{ ...Q, threadId: b.threadId }, "full q here:b"],
      [{ ...P, threadId: a.threadId, resultKey: "decision" }, "full p here:a decision"],
      [Q, "full q elsewhere:a"],
    ] as const;
    for (const [route, expected] of moved) {
      const next = routeScreenView(opened, route);
      expect([seen(next), scene(next)]).toEqual([expected, 1]);
    }
    const away = routeScreenView(opened, { ...FAR, threadId: far.threadId });
    expect(seen(away)).toBe("full far/p here:far");
    expect(scene(away)).not.toBe(1);
  });

  it("ends its stay with any change of access, and its page once its release or grants go", () => {
    const access: ViewAccess = {
      session: {},
      grants: "read",
      denied: false,
      release: "running",
      generation: "1",
    };
    const starting: ViewAccess = { ...access, release: "starting", generation: null };
    const stay = (view: ScreenView) => readScreenView(view).client?.stay;
    const changes: ReadonlyArray<readonly [ViewAccess, ViewAccess, "same" | "new"]> = [
      [access, { ...access, session: {} }, "same"],
      [access, { ...access, session: null }, "same"],
      [{ ...access, grants: null }, access, "same"],
      [access, { ...access, grants: "less" }, "new"],
      [access, { ...access, grants: null }, "new"],
      [access, { ...access, session: {}, generation: "2" }, "same"],
      [access, starting, "same"],
      [starting, { ...access, generation: "2" }, "same"],
      [access, { ...access, release: "off", generation: null }, "new"],
      [starting, { ...access, release: "updated", generation: null }, "new"],
      [access, { ...access, session: {}, grants: "less" }, "new"],
    ];
    for (const [before, now, page] of changes) {
      const next = reaccessScreenView(opened, before, now);
      expect(seen(next)).toBe("full p here:a");
      expect(stay(next)).not.toBe(stay(opened));
      expect(scene(next) === scene(opened)).toBe(page === "same");
    }
    expect(reaccessScreenView(opened, access, { ...access })).toBe(opened);
  });

  it("neither runs nor answers a call once the access it was made with is over", async () => {
    let current = true;
    const ran: string[] = [];
    const pending: Array<() => void> = [];
    const { "screenView.go": go } = underAccess(
      {
        "screenView.go": ({ projectId }) => {
          ran.push(projectId);
          return new Promise((resolve) => pending.push(() => resolve(projectId)));
        },
      },
      () => current,
    );
    const { signal } = new AbortController();
    const answered = go!({ projectId: "p" }, signal);
    pending[0]!();
    expect(await answered).toBe("p");
    const late = go!({ projectId: "q" }, signal);
    current = false;
    pending[1]!();
    expect(await late).toEqual({ ok: false, code: "cancelled" });
    expect(await go!({ projectId: "r" }, signal)).toEqual({ ok: false, code: "cancelled" });
    expect(ran).toEqual(["p", "q"]);
  });

  it("follows the projects it may visit", () => {
    const before = [
      { projectId: "p", label: "P", generation: "1" },
      { projectId: "q", label: "Q", generation: "1" },
    ];
    const visiting = travelScreenView(opened, Q.projectId);
    expect(seen(visiting)).toBe("full q elsewhere:a");
    const withoutQ = relistScreenView(visiting, here, before, before.slice(0, 1));
    expect([seen(withoutQ), scene(withoutQ)]).toEqual(["full p here:a", 1]);
    const newRoot = relistScreenView(opened, here, before, [
      { projectId: "p", label: "P", generation: "2" },
      before[1]!,
    ]);
    expect(seen(newRoot)).toBe("full p here:a");
    expect(readScreenView(newRoot).client?.stay).not.toBe(readScreenView(opened).client?.stay);
    expect(relistScreenView(opened, here, before, [...before])).toEqual(opened);
  });
});

describe("a phone's list and world", () => {
  const turn = (...events: ReadonlyArray<Parameters<typeof turnFace>[1]>) => {
    const faces = events.reduce(turnFace, OPENING_FACES);
    return [shownFace(faces), faces.page, offeredFace(faces), faces.attempt];
  };

  it.each([
    ["the list shows at once", [], ["list", "loading", "list", 0]],
    ["the world takes over when it has drawn", ["drawn"], ["world", "ready", "list", 0]],
    ["a list in use stays", ["listUsed", "drawn"], ["list", "ready", "world", 0]],
    ["a chosen list stays", ["chooseList", "drawn"], ["list", "ready", "world", 0]],
    ["a list keeps the world", ["drawn", "chooseList"], ["list", "ready", "world", 0]],
    ["the world comes back", ["drawn", "chooseList", "chooseWorld"], ["world", "ready", "list", 0]],
    ["a failure shows the list", ["drawn", "failed"], ["list", "failed", "world", 0]],
    ["a late drawing is nothing", ["failed", "drawn"], ["list", "failed", "world", 0]],
    ["trying again is a new page", ["failed", "retry"], ["list", "loading", "list", 1]],
    ["a reconnect is a new page", ["failed", "reconnected"], ["list", "loading", "list", 1]],
    [
      "a reconnect leaves a chosen list",
      ["drawn", "chooseList", "failed", "reconnected", "drawn"],
      ["list", "ready", "world", 1],
    ],
    [
      "a reconnect keeps a page that stayed",
      ["drawn", "reconnected"],
      ["world", "ready", "list", 0],
    ],
    ["so is asking for it", ["failed", "chooseWorld", "drawn"], ["world", "ready", "list", 1]],
    [
      "a page that starts over shows the list",
      ["drawn", "loading"],
      ["list", "loading", "list", 0],
    ],
  ] as const)("%s", (_name, events, expected) => {
    expect(turn(...events)).toEqual(expected);
  });
});

describe("what a view's environment says of it", () => {
  const release = { pluginId: "acme/world", releaseId: "1" };
  const configOf = (plugin?: object) =>
    ({
      environment: { environmentId: here },
      featurePlugins: plugin
        ? [{ ...release, hostApiVersion: featureHostCompatibility.hostApiVersion, ...plugin }]
        : [],
    }) as unknown as ServerConfig;
  const running = configOf({ available: true, generation: "g1" });
  const signedIn = (...scopes: ReadonlyArray<string>) =>
    AsyncResult.success({
      authenticated: true,
      sessionId: "s",
      scopes,
    } as unknown as AuthSessionState);
  const reading = signedIn(AuthOrchestrationReadScope);
  const connected = AsyncResult.success(Option.some({}));
  const gone = AsyncResult.success(Option.none<object>());
  const failedWith = (error: unknown) =>
    AsyncResult.failure<AuthSessionState, unknown>(Cause.fail(error), {
      previousSuccess: Option.some(reading),
    });

  const refusal = new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "t",
  });
  const says = (
    session: AsyncResult.AsyncResult<Option.Option<object>>,
    auth: AsyncResult.AsyncResult<AuthSessionState, unknown>,
    config: ServerConfig | null,
  ) => {
    const access = AtomRegistry.make().get(
      createViewAccessAtom({
        transportSessionAtom: () => Atom.make(session),
        sessionStateAtom: () => Atom.make(auth),
        configValueAtom: () => Atom.make(config),
      })(here, release),
    );
    const condition = viewCondition(access, false);
    return condition === "live" || condition === "stopped"
      ? condition
      : viewConditionText(condition, { name: "World", host: "Studio", access });
  };

  it.each([
    ["it runs", connected, reading, running, "live"],
    ["the server is away", gone, reading, running, "Reconnecting…"],
    ["a check failed on the network", connected, failedWith(new Error("net")), running, "live"],
    [
      "the plugin is starting",
      connected,
      reading,
      configOf({ available: false, startup: { status: "starting" } }),
      "Still starting. It becomes available here when it is ready.",
    ],
    [
      "the plugin is off",
      connected,
      reading,
      configOf({ available: false }),
      "World isn't running on this environment.",
    ],
    [
      "the plugin was removed",
      connected,
      reading,
      configOf(),
      "World isn't running on this environment.",
    ],
    [
      "another release runs",
      connected,
      reading,
      configOf({ releaseId: "2", available: true, generation: "g2" }),
      "Ready. Reload to use it here.",
    ],
    [
      "the host refused this device",
      gone,
      failedWith(refusal),
      running,
      "This device's access to Studio was revoked",
    ],
    [
      "this session may no longer read",
      connected,
      signedIn("terminal:operate"),
      configOf(),
      "This connection can't read from this plugin.",
    ],
    ["nothing has answered yet", gone, AsyncResult.initial(), null, "Loading…"],
  ] as const)("says what is true when %s", (_name, session, auth, config, expected) => {
    expect(says(session, auth, config)).toBe(expected);
  });
});
