// When plugins that declare `nativeInput` may run in a thread: "plain" declares nothing more, and
// "steering" declares `continues: ["steer"]`. nativeInputRequestDecisions.ts is production code.
// Modeled by hand: the host's requests (FeaturePreviews), Stop, the Mac's access, frames and a
// restart, for one run and one message a person queued. Its own queued run starting is left out.
import {
  carriesRequest,
  isPersonsMessage,
  isPersonsSteer,
  servesRequest,
} from "./nativeInputRequestDecisions.ts";

type Sender = "person" | "schedule" | "client" | "agent";
type Plugin = "plain" | "steering";
type Message = Parameters<typeof isPersonsMessage>[0];

// A schedule sends as the person who made it, and an outside client can speak for the user.
function written(author: Sender | "notice"): Message {
  if (author === "person") return { role: "user", createdBy: "user", creationSource: "web" };
  if (author === "schedule")
    return {
      role: "user",
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: "task" as never,
    };
  if (author === "client") return { role: "user", createdBy: "user", creationSource: "mcp" };
  if (author === "agent") return { role: "user", createdBy: "agent", creationSource: "mcp" };
  return {
    role: "user",
    createdBy: "agent",
    creationSource: "server",
    notification: { source: { kind: "system" }, outcome: "updated", summary: "resumed" } as never,
  };
}

let access: "off" | "observe" | "full" = "off";
/**
 * The running run: the host's request for it and what opened that, whether a person's message
 * started the run with nothing ending that since, and what a person asked in it. "stopped" is a
 * Stop or a change of access that no message of theirs has followed, "forgotten" a restart.
 */
let run: {
  request: "none" | "start" | "steer";
  started: boolean;
  asked: "no" | "yes" | "stopped" | "forgotten";
} = { request: "none", started: false, asked: "no" };
/**
 * The message a person left in the queue: whose it is now, whether its queued run still holds a
 * request, and what became of their ask: a Stop ended it, or a restart forgot it.
 */
let queued: {
  author: "none" | "person" | "agent";
  request: boolean;
  asks: "no" | "yes" | "forgotten";
} = { author: "none", request: false, asks: "no" };
/**
 * The agent's last frame. It is "live" while the request it was captured under is the run's, and
 * `old` once a Stop or a change of access came after it.
 */
let frame: { is: "none" | "live" | "ended"; old: boolean } = { is: "none", old: false };
let wrong: "" | "unasked" | "continued" | "after-stop" | "old-frame" | "turned-away" = "";

// FeaturePreviews.previewEvents steer: it joins the run's request, or opens one for steers.
function steer() {
  if (run.request === "none") run = { request: "steer", started: run.started, asked: run.asked };
}

// FeaturePreviews.stopSessions("native-input"): every request of the thread ends.
function endRequests() {
  run = { request: "none", started: false, asked: run.asked === "no" ? "no" : "stopped" };
  queued = { author: queued.author, request: false, asks: "no" };
  if (frame.is !== "none") frame = { is: "ended", old: true };
}

/** Anyone sends a message that starts a run or joins the running one. */
export function send(author: Sender, how: "start" | "steer") {
  if (how === "start") {
    // The run before it ended, and its request with it. Only a person's message opens the new one.
    const opens = isPersonsMessage(written(author));
    run = { request: opens ? "start" : "none", started: author === "person", asked: "no" };
    if (frame.is !== "none") frame = { is: "ended", old: frame.old };
  } else if (isPersonsSteer("message.dispatch", written(author))) steer();
  if (author === "person") run = { request: run.request, started: run.started, asked: "yes" };
}

/** A person's message waits in the queue, in a queued run of its own. */
export function personQueues() {
  if (queued.author !== "none") return;
  queued = { author: "person", request: isPersonsMessage(written("person")), asks: "yes" };
}

/** The queued message joins the running run: a steer that waited, or anyone's promotion of it. */
export function queuedIsSteered() {
  if (queued.author === "none") return;
  if (carriesRequest(queued.request, written(queued.author))) steer();
  // What a person wrote before a Stop does not ask again, and a restart forgot what they asked.
  if (queued.author === "person") {
    if (queued.asks === "yes") run = { request: run.request, started: run.started, asked: "yes" };
    else if (run.asked === "no")
      run = {
        request: run.request,
        started: run.started,
        asked: queued.asks === "no" ? "stopped" : "forgotten",
      };
  }
  queued = { author: "none", request: false, asks: "no" };
}

/** An agent rewrites the person's queued message, which makes the message its own. */
export function agentRewritesQueued() {
  if (queued.author !== "person") return;
  queued = { author: "agent", request: queued.request, asks: "no" };
}

/** Another command writes the person's message in the run again, as an edit or a repair does. */
export function messageIsWrittenAgain() {
  if (run.asked === "no") return;
  if (isPersonsSteer("queued-run.edit", written("person"))) steer();
}

/** Stop in the viewer, or the plugin's stop operation. */
export function stop() {
  endRequests();
}

/** Settings changes the Mac's access, which ends every request as Stop does. */
export function accessChanges(to: "off" | "observe" | "full") {
  // NativeInputAccess.setLevel never grants observation from off.
  if (to === access || (access === "off" && to === "observe")) return;
  access = to;
  endRequests();
}

/** The server restarts. Requests live in memory, and its own notice resumes the run. */
export function restart() {
  const opens = isPersonsMessage(written("notice"));
  run = {
    request: opens ? "start" : "none",
    started: false,
    asked: run.asked === "yes" ? "forgotten" : run.asked,
  };
  queued = {
    author: queued.author,
    request: false,
    asks: queued.asks === "yes" ? "forgotten" : queued.asks,
  };
  frame = { is: "none", old: false };
}

/** The agent calls a plugin's tool: toolkit.ts needs a request that serves it, and the access. */
export function agentObserves(plugin: Plugin) {
  if (run.request === "none" || access === "off") return;
  const declared = plugin === "steering" ? (["steer"] as const) : undefined;
  if (!servesRequest(declared, run.request === "steer" ? "steer" : undefined)) {
    if (run.request === "start") wrong = "turned-away";
    return;
  }
  if (run.asked === "no") wrong = "unasked";
  else if (plugin === "plain" && !run.started) wrong = "continued";
  else if (run.asked === "stopped") wrong = "after-stop";
  frame = { is: "live", old: false };
}

/** FeaturePreviews.click: the request the frame was captured under must still be the run's. */
export function agentClicks() {
  if (frame.is !== "live" || access !== "full") return;
  if (frame.old) wrong = "old-frame";
  frame = { is: "none", old: false };
}

/** Native input runs only after a person's message in that run. */
export const runsOnlyAfterAPersonWroteIntoTheRun = () => wrong !== "unasked";
/** A plugin that declares no continuation runs only for the person's message that started the run. */
export const aPluginThatDeclaresNothingIsGatedAsBefore = () => wrong !== "continued";
/** A Stop or a change of access holds until the person's next message. */
export const aStopHoldsUntilThePersonWritesAgain = () => wrong !== "after-stop";
/** No frame from before a Stop or a change of access clicks. */
export const noFrameFromBeforeAStopClicks = () => wrong !== "old-frame";
/** The message that starts a run opens it for every plugin, as before. */
export const thePersonsRunStaysOpenToEveryPlugin = () =>
  wrong !== "turned-away" && (!run.started || run.request === "start");
/** What a person asked in the run stays open to a steering plugin until a Stop or a restart. */
export const whatAPersonAskedStaysOpen = () => run.asked !== "yes" || run.request !== "none";
