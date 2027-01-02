import type * as Brand from "effect/Brand";

import type { PluginPageProps } from "./ui.ts";
import type {
  PluginProjectNavigation,
  WorkspaceActionResult,
  WorkspacePanelProps,
} from "./workspace.ts";

/**
 * Names one unbroken stay in one project. It changes when the view travels, when the project gets a
 * new root and when access changes, never when only the thread does. Drop a reply asked for in an
 * earlier stay.
 */
export type ScreenViewStay = string & Brand.Brand<"ScreenViewStay">;

export interface ScreenViewThread {
  readonly threadId: string;
  readonly projectId: string;
}

/** What a view may do with a thread. It exists only while the thread's own project is on show. */
export type ScreenViewThreadTools = Pick<
  WorkspacePanelProps,
  "scope" | "activity" | "parts" | "labels" | "followFile" | "operatorPresence" | "operatorActivity"
> & {
  readonly actions: Omit<WorkspacePanelProps["actions"], "openSource">;
};

/** The thread the user has in hand, and whether the view stands in its project. */
export type ScreenViewHand =
  | { readonly at: "none" }
  | {
      readonly at: "here";
      readonly thread: ScreenViewThread;
      readonly tools: ScreenViewThreadTools;
      /** An opaque key from a search result. Validate it before reading anything. */
      readonly result?: { readonly key: string; readonly close: () => void };
    }
  | {
      readonly at: "elsewhere";
      readonly thread: ScreenViewThread;
      readonly back: () => Promise<WorkspaceActionResult>;
    }
  | { readonly at: "returning"; readonly thread: ScreenViewThread };

/**
 * What the live view of a plugin screen receives. The host keeps one mount and passes a new place or
 * hand as new props. It never says where on screen the view is. A phone draws it to the screen's
 * bottom edge, so keep controls clear of that edge by `env(safe-area-inset-bottom)`.
 *
 * On web the mount also outlives a server that stops and comes back with the same release. Until
 * then the view is not displayed, has no projects to list, and its calls fail. Code that throws
 * ends the mount, and T3 offers the user another.
 */
export interface ScreenViewProps {
  readonly environmentId: string;
  readonly place: {
    readonly projectId: string;
    readonly stay: ScreenViewStay;
    readonly actions?: PluginPageProps["actions"];
  };
  readonly hand: ScreenViewHand;
  readonly travel: {
    readonly projects: Pick<PluginProjectNavigation, "getSnapshot" | "subscribe" | "readProject">;
    readonly movingTo: string | null;
    readonly go: (projectId: string) => Promise<WorkspaceActionResult>;
  };
  /** Call once something is drawn. A phone shows the screen's native list until then. */
  readonly ready: () => void;
}
