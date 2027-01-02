// screenViewBridge.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** What the user asked a phone to show. Until they say, the world replaces the list once it is drawn. */
export type ViewFace = "auto" | "world" | "list";
/** Where the web view that draws the world is. A failed one is gone until the user tries again. */
export type ViewPage = "loading" | "ready" | "failed";

/**
 * A phone's plugin screen with a live view: the native list and the world, one over the other. The
 * list reads and shows from the start, and the world loads under it.
 */
export interface ViewFaces {
  readonly face: ViewFace;
  readonly page: ViewPage;
  /** Counts the web views the user asked for again. */
  readonly attempt: number;
}

export const OPENING_FACES: ViewFaces = { face: "auto", page: "loading", attempt: 0 };

export type ViewFaceEvent =
  /** The web view loads, at first or again after its process ended. */
  | "loading"
  /** The plugin says it drew the world. */
  | "drawn"
  /** The page could not load or run, or drew nothing in time. */
  | "failed"
  /** The user scrolled or tapped the list. */
  | "listUsed"
  | "chooseWorld"
  | "chooseList"
  | "retry"
  /** The environment can show the view again, after it could not. */
  | "reconnected";

const again = (faces: ViewFaces, face: ViewFace): ViewFaces => ({
  face,
  page: "loading",
  attempt: faces.attempt + 1,
});

/** The only way the faces change. An event that changes nothing returns the same faces. */
export function turnFace(faces: ViewFaces, event: ViewFaceEvent): ViewFaces {
  const { face, page } = faces;
  switch (event) {
    case "loading":
      return page === "ready" ? { ...faces, page: "loading" } : faces;
    case "drawn":
      return page === "loading" ? { ...faces, page: "ready" } : faces;
    case "failed":
      return page === "failed" ? faces : { ...faces, page: "failed" };
    case "listUsed":
      // The list must not go from under a finger.
      return page === "loading" && face !== "list" ? { ...faces, face: "list" } : faces;
    case "chooseWorld":
      if (page === "failed") return again(faces, "world");
      return face === "world" ? faces : { ...faces, face: "world" };
    case "chooseList":
      return face === "list" ? faces : { ...faces, face: "list" };
    case "retry":
      return page === "failed" ? again(faces, "auto") : faces;
    case "reconnected":
      return page === "failed" ? again(faces, face) : faces;
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export const shownFace = ({ face, page }: ViewFaces): "world" | "list" =>
  page === "ready" && face !== "list" ? "world" : "list";

/** What the switch in the bar offers: the face not chosen. A world still loading is already chosen. */
export const offeredFace = ({ face, page }: ViewFaces): "world" | "list" =>
  page === "failed" || face === "list" ? "world" : "list";
