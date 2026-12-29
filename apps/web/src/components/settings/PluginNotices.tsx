import { useAtomValue } from "@effect/atom-react";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import { secretApprovalPluginDownNotice } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginKind,
} from "@t3tools/contracts/pluginCatalog";
import type { ServerProviderPlugin } from "@t3tools/contracts/server";
import { T, useGT, useMessages, Var } from "gt-react";
import { BotIcon, InfoIcon, PuzzleIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { leftoverPlugins } from "@t3tools/client-runtime/pluginCatalog";
import { PluginRestartNotice } from "./PluginRestartNotice";
import { waitWhile, type PluginActions } from "./usePluginActions";

/** What holds for every plugin on the environment, or for one kind on a details page. */
export function PluginNotices({
  catalog,
  canChange,
  actions,
  environmentId,
  environmentLabel,
  busy,
  kind,
}: {
  readonly catalog: PluginCatalog;
  readonly canChange: boolean;
  readonly actions: Pick<PluginActions, "run">;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly busy: boolean;
  readonly kind?: PluginKind;
}) {
  const gt = useGT();
  const overridden = [
    ...(catalog.overridden.provider && kind !== "feature" ? ["T3CODE_PROVIDER_PLUGINS"] : []),
    ...(catalog.overridden.feature && kind !== "provider" ? ["T3CODE_FEATURE_PLUGINS"] : []),
  ];
  return (
    <>
      {catalog.intelligenceProblem && kind !== "provider" ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>{gt`Project intelligence`}</AlertTitle>
          <AlertDescription>{catalog.intelligenceProblem.message}</AlertDescription>
          {canChange && catalog.intelligenceProblem.canReset ? (
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                {...waitWhile(busy, () => void actions.run({ action: "resetInvalidIntelligence" }))}
              >
                <T>Reset</T>
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ) : null}
      {kind === undefined ? <SecretApprovalNotice environmentId={environmentId} /> : null}
      {catalog.restartRequired ? (
        <PluginRestartNotice
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          busy={busy}
        />
      ) : (
        <LeftoverPluginsNotice environmentId={environmentId} />
      )}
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

/** An installed plugin that asks for approval of each secret use cannot run, so nothing asks. */
export function SecretApprovalNotice({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const messages = useMessages();
  const pluginDown = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.secretApprovalPluginDown === true,
  );
  if (!pluginDown) return null;
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertDescription>{messages(secretApprovalPluginDownNotice)}</AlertDescription>
    </Alert>
  );
}

const NO_PLUGINS: ReadonlyArray<ServerProviderPlugin> = [];

/** This window loaded a plugin's code, which stays until the next load even when the plugin is gone. */
function LeftoverPluginsNotice({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const servesThisPage = usePrimaryEnvironmentId() === environmentId;
  const running = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    // A server without provider plugins sends no list.
    (config) => config && (config.providerPlugins ?? NO_PLUGINS),
  );
  if (!servesThisPage || leftoverPlugins(running, getProviderPluginClients()).length === 0)
    return null;
  return (
    <Alert variant="info">
      <RotateCwIcon />
      <AlertTitle>
        <T>Reload to finish</T>
      </AlertTitle>
      <AlertDescription>
        <T>This window still runs the code of a plugin that was removed or is not allowed.</T>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
          <T>Reload</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}

/** Releases carry no icon, so this shows where the plugin works: with providers or in the app. */
/** The plugin's own icon as a rounded tile, else a glyph for its kind on a plain one. */
export function PluginIcon({
  kind,
  icon,
  className = "size-10",
}: {
  readonly kind: PluginKind;
  readonly icon?: string | undefined;
  readonly className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (icon !== undefined && icon !== failed) {
    return (
      <img
        src={icon}
        alt=""
        onError={() => setFailed(icon)}
        className={cn("shrink-0 rounded-lg object-cover", className)}
      />
    );
  }
  const Glyph = kind === "provider" ? BotIcon : PuzzleIcon;
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground",
        className,
      )}
    >
      <Glyph className="size-1/2" />
    </span>
  );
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
      <Button size="xs" variant="outline" {...waitWhile(retrying, onRetry)}>
        <T>Try again</T>
      </Button>
    </div>
  );
}
