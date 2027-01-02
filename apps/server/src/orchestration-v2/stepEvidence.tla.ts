// A plugin finds every step that T3 saved: its node, and its name in the change feed. The rules are
// stepEvidence.ts. The reports, the saves and a plugin that follows one change a page are modeled.
// T3 stores no node for these steps. stepSaver.tla.ts models when a save happens.
import { isStepChange, nameProgressChanges, recordSources } from "./stepEvidence.ts";

type Status = "none" | "running" | "completed";
type Step = "edit" | "command";

let edit: Status = "none";
let command: Status = "none";
let savedEdit: Status = "none";
let savedCommand: Status = "none";

let head = 0;
let changes: ReadonlyArray<{ name: Step; sequence: number }> = [];

let followed = 0;
let knownEdit: Status = "none";
let knownCommand: Status = "none";
let missedNode = false;
let missedChange = false;
let savedText = false;

const after = (status: Status): Status => (status === "none" ? "running" : "completed");

export function editReports() {
  edit = after(edit);
}

export function commandReports() {
  command = after(command);
}

/** Output streams into the edit, whose status stays the same. */
export function textStreams() {
  if (edit === "running" && isStepChange(edit, edit)) savedText = true;
}

export function save() {
  const names: Step[] = [];
  if (edit !== savedEdit) names.push("edit");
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
}

export function followChanges() {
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

export function readNodes() {
  if (savedEdit !== "none" && !recordSources("node").includes("rebuilt")) missedNode = true;
}

export const everySavedStepHasItsNode = () => !missedNode;
export const textAloneIsNotSaved = () => !savedText;
export const everySavedStepIsNamedInTheChanges = () => !missedChange;
