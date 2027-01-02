import type {
  ScreenViewProps,
  ScreenViewStay,
  WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import * as Brand from "effect/Brand";

import type { ViewThread } from "./screenViewBridgeRules.ts";

// Web's stage and the page a phone mounts both give a live view its props from here.

const stayOf = Brand.nominal<ScreenViewStay>();

export const screenViewPlace = (
  { projectId, stay }: { readonly projectId: string; readonly stay: number },
  actions: ScreenViewProps["place"]["actions"],
): ScreenViewProps["place"] => ({
  projectId,
  stay: stayOf(String(stay)),
  ...(actions && { actions }),
});

type Hand = ScreenViewProps["hand"];

export function screenViewHand(
  hand:
    | { readonly at: "none" }
    | {
        readonly at: "here";
        readonly thread: ViewThread;
        readonly resultKey?: string | null | undefined;
      }
    | { readonly at: "elsewhere" | "returning"; readonly thread: ViewThread },
  host: {
    readonly tools: Extract<Hand, { readonly at: "here" }>["tools"];
    readonly closeResult: () => void;
    readonly go: (projectId: string) => Promise<WorkspaceActionResult>;
  },
): Hand {
  if (hand.at === "none") return { at: "none" };
  const { threadId, projectId } = hand.thread;
  const thread = { threadId, projectId };
  switch (hand.at) {
    case "here":
      return {
        at: "here",
        thread,
        tools: host.tools,
        ...(hand.resultKey != null && {
          result: { key: hand.resultKey, close: host.closeResult },
        }),
      };
    case "elsewhere":
      return { at: "elsewhere", thread, back: () => host.go(projectId) };
    case "returning":
      return { at: "returning", thread };
  }
}
