// A native client edits a project's actions from what its editor opened with, while another client
// can save the same action and settings access can go before the user confirms. projectActionsRules.ts
// decides when the client writes; the other client, access and the user are modeled.
import type { ProjectScript } from "@t3tools/contracts/project";

import { mayWriteActionChange } from "./projectActionsRules.ts";

const script = (command: string): ProjectScript =>
  ({ id: "a", name: "a", command, icon: "play", runOnWorktreeCreate: false }) as ProjectScript;

/** The action as the environment holds it now. */
let saved = script("x");
let canWrite = true;
/** What the editor opened with, while it is open. */
let opened: ProjectScript | null = null;
/** The client wrote over another client's save, or without access. */
let wrongWrite = false;

export const otherClientSaves = () => {
  saved = script(saved.command === "x" ? "y" : "x");
};
export const accessRevoked = () => {
  canWrite = false;
};
export const accessGranted = () => {
  canWrite = true;
};
export const userOpensEditor = () => {
  if (opened === null) opened = saved;
};

/** The user confirms the change; the client reads the saved actions again first. */
export const userSaves = () => {
  if (opened === null) return;
  const from = opened;
  opened = null;
  if (!mayWriteActionChange({ canWrite, opened: from, id: "a", current: [saved] })) return;
  if (!canWrite || saved.command !== from.command) wrongWrite = true;
  saved = script("z");
};

/** Only with access, and never over a change saved since the editor opened. */
export const neverOverwritesAnotherSave = () => !wrongWrite;
