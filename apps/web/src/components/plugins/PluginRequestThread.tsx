import type { ScopedThreadRef } from "@t3tools/contracts";

import { useOpenThreadFamily } from "../ThreadRouteView";
import WorkflowThreadPane from "../workflows/WorkflowThreadPane";

/** Loaded on demand: a plugin page must not load the chat until a request opens over it. */
export default function PluginRequestThread({ target }: { readonly target: ScopedThreadRef }) {
  // The owner can be an older settled thread the shell leaves out.
  useOpenThreadFamily(target, true);
  return <WorkflowThreadPane viaEnvironmentId={target.environmentId} threadRef={target} />;
}
