import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChevronRightIcon, PuzzleIcon } from "lucide-react";

import { useThreadPluginShortcuts } from "../plugins/useThreadPluginShortcuts";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadProjectPluginRows(props: {
  readonly project: EnvironmentProject;
  readonly threadId: ThreadId;
}) {
  const shortcuts = useThreadPluginShortcuts(props.project, props.threadId);
  return shortcuts.map(({ id, title, open }) => (
    <ThreadDetailsControl key={id} onClick={open} title={title}>
      <PuzzleIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span dir="auto" className="min-w-0 flex-1 truncate">
        {title}
      </span>
      <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />
    </ThreadDetailsControl>
  ));
}
