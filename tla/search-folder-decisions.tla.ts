// One question searches a checkout several times. T3 decides for each folder whether the project may
// read it, keeps that answer for the later searches, and reads all of them again before it delivers.
// Another project can take the folder at any moment. How answers are kept and proved is the server's
// own code; observing a folder is modeled.
import {
  keepDecisions,
  keptDecisionsHold,
  noKeptDecisions,
  undecidedFolders,
} from "../apps/server/src/plugins/keptCheckoutDecisions.ts";

const FOLDERS = ["a", "b"] as const;
type Folder = (typeof FOLDERS)[number];
type Decision = "included" | "excluded";

let owned: Record<Folder, boolean> = { a: true, b: true };
let kept = noKeptDecisions<Decision>();
let named: Record<Folder, boolean> = { a: false, b: false };
let step: "searching" | "delivered" | "refused" = "searching";
let deliveredForeign = false;

const observe = (names: ReadonlyArray<string>) => {
  const decisions = names.map((name): Decision =>
    owned[name as Folder] ? "included" : "excluded",
  );
  return { key: decisions.join(), decisions };
};

export function takeFolder(folder: Folder) {
  owned[folder] = false;
}

export function search(folder: Folder) {
  if (step !== "searching") return;
  const added = undecidedFolders(kept, [folder]);
  if (added.length > 0) kept = keepDecisions(kept, added, observe(added));
  if (kept.decided.get(folder) === "included") named[folder] = true;
}

export function finish() {
  if (step !== "searching") return;
  const again = kept.batches.map((batch) => observe(batch.names).key);
  if (!keptDecisionsHold(kept, again)) {
    step = "refused";
    return;
  }
  if (FOLDERS.some((folder) => named[folder] && !owned[folder])) deliveredForeign = true;
  step = "delivered";
}

export const neverNamesAnotherProjectsFolder = () => !deliveredForeign;
