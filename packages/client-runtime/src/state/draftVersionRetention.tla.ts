// A phone's composer shows one version of a draft while the history keeps another with a picked
// file. The app's attachment cleanup releases files no draft names, but keeps those the hidden
// versions name: hiddenVersionAttachments in draftVersionRules.ts, which both mobile clients call.
import { hiddenVersionAttachments, releasableAttachments } from "./draftVersionRules.ts";

const draftKey = "env:t";
const versions = [
  { id: "mine", draftKey, content: { attachments: [{ id: "a", file: "a.png" }] } },
  { id: "theirs", draftKey, content: { attachments: [{ id: "b", file: "b.png" }] } },
];

let shown = "mine";
let files = new Set(["a.png", "b.png"]);
let showedMissingFile = false;

// The cleanup after a send or a removal: files the shown draft names stay, and of the rest only
// those no hidden version names are released.
export function cleanupRuns() {
  const shownVersion = versions.find((version) => version.id === shown)!;
  const shownFiles = new Set(shownVersion.content.attachments.map((attachment) => attachment.file));
  const released = releasableAttachments(
    [...files].filter((file) => !shownFiles.has(file)).map((file) => ({ file })),
    hiddenVersionAttachments<{ readonly file: string }>(versions, { [draftKey]: shown }),
    (a, b) => a.file === b.file,
  );
  files = new Set([...files].filter((file) => !released.some((each) => each.file === file)));
}

// The user uses the other version from the notice.
export function userShowsOther() {
  shown = shown === "mine" ? "theirs" : "mine";
  const version = versions.find((each) => each.id === shown)!;
  if (version.content.attachments.some((attachment) => !files.has(attachment.file)))
    showedMissingFile = true;
}

export const neverShowsAMissingFile = () => !showedMissingFile;
