// A phone renders thumbnails of the draft's images for a plugin page while the user keeps
// working: they switch drafts and remove images before a render finishes. What the phone keeps
// of a finished render is hostThumbnails.ts's rule, checked against the draft shown then.
import { thumbnailStillCurrent } from "./hostThumbnails.ts";

let draftKey = "a";
let attached: ReadonlyArray<string> = ["img"];
// The render in flight: the draft and image it was started for.
let rendering: { readonly draftKey: string; readonly id: string } | null = null;
let keptStale = false;

export function renderStarts() {
  if (rendering !== null || !attached.includes("img")) return;
  rendering = { draftKey, id: "img" };
}

export function userSwitchesDraft() {
  draftKey = draftKey === "a" ? "b" : "a";
  // The other draft holds an image of the same id, as a copied draft does.
  attached = ["img"];
}

export function userRemovesImage() {
  attached = [];
}

export function userAttachesImage() {
  attached = ["img"];
}

export function renderFinishes() {
  if (rendering === null) return;
  const started = rendering;
  rendering = null;
  if (
    !thumbnailStillCurrent({
      draftKeyAtStart: started.draftKey,
      draftKeyNow: draftKey,
      attachmentId: started.id,
      attachedNow: attached,
    })
  )
    return;
  if (started.draftKey !== draftKey || !attached.includes(started.id)) keptStale = true;
}

export const neverKeepsAStaleThumbnail = () => !keptStale;
