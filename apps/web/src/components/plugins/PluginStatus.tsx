import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";

/** What a plugin's view, panel or page says in the place it would fill. */
export function PluginStatus({
  children,
  action,
}: {
  readonly children: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-5 text-center text-sm text-muted-foreground">
      <p role="status">{children}</p>
      {action}
    </div>
  );
}

/** The plugin's code threw. T3 goes on around it, and the user decides when to run it again. */
export function PluginStopped({
  name,
  onRetry,
}: {
  readonly name: string;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <PluginStatus
      action={
        <Button size="sm" variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      }
    >
      {gt`${{ name }} stopped unexpectedly.`}
    </PluginStatus>
  );
}
