import type { WorkspaceActionButtonProps, WorkspaceLabels } from "@t3tools/plugin-api/ui";
import { useGT } from "gt-react";

import { Button } from "../ui/button";

/** The button a workspace panel draws its actions with, in the app and in the runtime page. */
export function WorkspaceActionButton(props: WorkspaceActionButtonProps) {
  return <Button variant="outline" size="sm" {...props} />;
}

/** The copy a workspace panel shows, translated by the host that mounts it. */
export function useWorkspaceLabels(): WorkspaceLabels {
  const gt = useGT();
  return {
    agents: gt`Agents`,
    activity: gt`Activity`,
    follow: gt`Follow`,
    following: gt`Following`,
    pause: gt`Pause`,
    paused: gt`Paused`,
    resume: gt`Resume`,
    pin: gt`Pin`,
    pinned: gt`Pinned`,
    unpin: gt`Unpin`,
    attach: gt`Attach context`,
    attached: gt`Attached to draft`,
    attachUnavailable: gt`Context attachment unavailable`,
    open: gt`Open`,
    loading: gt`Loading…`,
    unavailable: gt`Unavailable`,
    disconnected: gt`Disconnected`,
    waiting: gt`Waiting for activity`,
    noTarget: gt`This activity has no resource to display`,
    truncated: gt`Showing recent activity`,
    newActivity: gt`New activity`,
  };
}
