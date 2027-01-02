// A plugin's evidence read sees every step T3's own reader sees, no later. The rules are
// stepEvidence.ts. The agent's reports, the batch, the save and the plugin's reads are modeled;
// FeatureEvidenceHost.execution.test.ts checks them against the real store. T3 stores no node here.
import {
  isStepChange,
  nameProgressChanges,
  recordSources,
  savesStepsFirst,
} from "./stepEvidence.ts";

type Status = "none" | "running" | "completed";
type Step = "edit" | "command";

/** What T3's own thread view shows, which is also what the batch holds over the saved records. */
let edit: Status = "none";
let command: Status = "none";
let savedEdit: Status = "none";
let savedCommand: Status = "none";
let text: "none" | "pending" | "saved" = "none";
let stepPending = false;

let head = 0;
let changes: ReadonlyArray<{ name: Step; sequence: number }> = [];

/** The plugin's snapshot, and what following the changes up to it has told the plugin. */
let snapshot = -1;
let followed = 0;
let knownEdit: Status = "none";
let knownCommand: Status = "none";

let readLate = false;
let missedNode = false;
let missedChange = false;
let brokeSnapshot = false;
let savedTextAlone = false;

function save() {
  const names: Step[] = [];
  if (edit !== savedEdit || text === "pending") names.push("edit");
  if (command !== savedCommand) names.push("command");
  if (names.length === 0) return;
  const reserved = head + names.length + 1;
  changes = [
    ...changes.filter((change) => !names.includes(change.name)),
    ...nameProgressChanges(reserved, names),
  ];
  head = reserved;
  savedEdit = edit;
  savedCommand = command;
  if (text === "pending") text = "saved";
  stepPending = false;
}

export function editReports() {
  if (edit === "completed") return;
  const status = edit === "none" ? "running" : "completed";
  if (isStepChange(edit, status)) stepPending = true;
  edit = status;
}

export function commandReports() {
  if (command === "completed") return;
  const status = command === "none" ? "running" : "completed";
  if (isStepChange(command, status)) stepPending = true;
  command = status;
}

/** Output streams into the edit, whose status stays the same. */
export function textStreams() {
  if (edit !== "running" || text !== "none") return;
  if (isStepChange(edit, edit)) stepPending = true;
  text = "pending";
}

export function windowEnds() {
  save();
}

/** The plugin takes a snapshot, then follows the changes one a page. */
export function startRead() {
  if (savesStepsFirst({ boundToSnapshot: false }) && stepPending) {
    if (edit === savedEdit && command === savedCommand) savedTextAlone = true;
    save();
  }
  snapshot = head;
  if (edit !== savedEdit || command !== savedCommand) readLate = true;
  let rest = changes.filter((change) => change.sequence > followed);
  while (rest.length > 0) {
    const next = rest[0]!;
    if (next.name === "edit") knownEdit = savedEdit;
    else knownCommand = savedCommand;
    followed = next.sequence;
    rest = rest.filter((change) => change.sequence > next.sequence);
  }
  if (knownEdit !== savedEdit || knownCommand !== savedCommand) missedChange = true;
}

/** The plugin reads the steps' nodes at the snapshot it took. */
export function readNodes() {
  if (snapshot !== head) return;
  if (savesStepsFirst({ boundToSnapshot: true }) && stepPending) save();
  if (snapshot !== head) brokeSnapshot = true;
  else if (savedEdit !== "none" && !recordSources("node").includes("rebuilt")) missedNode = true;
}

export const aReadSeesEveryStepT3Shows = () => !readLate;
export const everyStepHasItsNode = () => !missedNode;
export const everyStepIsNamedInTheChanges = () => !missedChange;
export const aReadKeepsItsOwnSnapshot = () => !brokeSnapshot;
export const textAloneWaitsForTheWindow = () => !savedTextAlone;
