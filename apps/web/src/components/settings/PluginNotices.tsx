import type { PluginCatalog, PluginCatalogEntry, PluginKind } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { BotIcon, InfoIcon, PuzzleIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

/** What holds for every plugin on the environment, or for one kind on a details page. */
export function PluginNotices({
  catalog,
  canChange,
  environmentLabel,
  kind,
}: {
  readonly catalog: PluginCatalog;
  readonly canChange: boolean;
  readonly environmentLabel: string;
  readonly kind?: PluginKind;
}) {
  const overridden = [
    ...(catalog.overridden.provider && kind !== "feature" ? ["T3CODE_PROVIDER_PLUGINS"] : []),
    ...(catalog.overridden.feature && kind !== "provider" ? ["T3CODE_FEATURE_PLUGINS"] : []),
  ];
  return (
    <>
      {catalog.restartRequired ? (
        <Alert variant="info">
          <RotateCwIcon />
          <AlertTitle>
            <T>
              Restart T3 Code on <Var>{environmentLabel}</Var> to finish
            </T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Plugin changes start after the restart. Quit and reopen the T3 Code app on that
              machine, or restart its server if it runs without the app. Restarting stops running
              agents.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
      {overridden.map((variable) => (
        <Alert key={variable} variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>
            {variable === "T3CODE_PROVIDER_PLUGINS" ? (
              <T>Provider plugins are set outside T3 Code</T>
            ) : (
              <T>App plugins are set outside T3 Code</T>
            )}
          </AlertTitle>
          <AlertDescription>
            <p>
              <T>
                <code>
                  <Var>{variable}</Var>
                </code>{" "}
                replaces the plugins saved here. Unset it on <Var>{environmentLabel}</Var> to change
                them.
              </T>
            </p>
          </AlertDescription>
        </Alert>
      ))}
      {canChange ? null : (
        <Alert>
          <InfoIcon />
          <AlertDescription>
            <T>
              You can see the plugins on <Var>{environmentLabel}</Var>, but this connection can't
              change them.
            </T>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

/** Releases carry no icon, so this shows where the plugin works: with providers or in the app. */
export function PluginIcon({ kind }: { readonly kind: PluginKind }) {
  const Glyph = kind === "provider" ? BotIcon : PuzzleIcon;
  return <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
}

export function PluginStateBadge({ plugin }: { readonly plugin: PluginCatalogEntry }) {
  const gt = useGT();
  if (!plugin.installed) return null;
  if (plugin.installed.unavailable) return <Badge variant="error">{gt`Unavailable`}</Badge>;
  return (
    <>
      {plugin.accountRequest ? <Badge variant="warning">{gt`Needs confirmation`}</Badge> : null}
      {!plugin.installed.enabled ? <Badge variant="outline">{gt`Disabled`}</Badge> : null}
      {plugin.update === "digest-changed" ? (
        <Badge variant="warning">{gt`Files changed`}</Badge>
      ) : null}
    </>
  );
}

export function OfficialBadge() {
  return (
    <Badge variant="secondary">
      <T context="label on plugins published by the T3 Code team">Official</T>
    </Badge>
  );
}

export function PluginLoadError({
  message,
  retrying,
  onRetry,
}: {
  readonly message: string;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 sm:px-4">
      <p role="alert" className="text-sm text-destructive">
        {message}
      </p>
      <Button size="xs" variant="outline" disabled={retrying} onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}
