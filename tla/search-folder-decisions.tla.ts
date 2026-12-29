// One question searches a checkout several times. T3 decides for each folder whether the project may
// read it, keeps that answer for the later searches, and reads all of them again before it delivers.
// Another project can take the folder at any moment. This checks the protocol, not the server. The
// switch is the rule that makes keeping an answer safe; false is the gap it closes.

// checkoutExclusions "verify": every kept decision is read again before the answer leaves.
const VERIFIES_KEPT_DECISIONS: boolean = true;

const FOLDERS = ["a", "b"] as const;
type Folder = (typeof FOLDERS)[number];

let owned: Record<Folder, boolean> = { a: true, b: true };
let kept: Record<Folder, "none" | "included" | "excluded"> = { a: "none", b: "none" };
let named: Record<Folder, boolean> = { a: false, b: false };
let step: "searching" | "delivered" | "refused" = "searching";
let deliveredForeign = false;

export function takeFolder(folder: Folder) {
  owned[folder] = false;
}

export function search(folder: Folder) {
  if (step !== "searching") return;
  if (kept[folder] === "none") kept[folder] = owned[folder] ? "included" : "excluded";
  if (kept[folder] === "included") named[folder] = true;
}

export function finish() {
  if (step !== "searching") return;
  const holds = FOLDERS.every(
    (folder) => kept[folder] === "none" || (kept[folder] === "included") === owned[folder],
  );
  if (VERIFIES_KEPT_DECISIONS && !holds) {
    step = "refused";
    return;
  }
  if (FOLDERS.some((folder) => named[folder] && !owned[folder])) deliveredForeign = true;
  step = "delivered";
}

export const neverNamesAnotherProjectsFolder = () => !deliveredForeign;
