import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect } from "react";

import { useOpenThreadFamily } from "../ThreadRouteView";
import WorkflowThreadPane from "../workflows/WorkflowThreadPane";

/** Loaded on demand: a plugin page must not load the chat until a request opens over it. */
export default function PluginRequestThread(props: {
  readonly target: ScopedThreadRef;
  readonly onShown: () => void;
}) {
  const { target, onShown } = props;
  // The owner can be an older settled thread the shell leaves out.
  useOpenThreadFamily(target, true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the waiting host action that the chat has committed
  useLayoutEffect(onShown, [onShown]);
  return <WorkflowThreadPane viaEnvironmentId={target.environmentId} threadRef={target} />;
}
