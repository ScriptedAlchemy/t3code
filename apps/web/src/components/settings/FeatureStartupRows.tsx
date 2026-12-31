import { useAtomValue } from "@effect/atom-react";
import { pluginsNeedingAttention } from "@t3tools/client-runtime/pluginCatalog/startup";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "~/localApi";

import { featureKey, unloadedFeaturesAtom } from "../../federation/unloadedFeatures";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { useCommandResult } from "./pluginCatalog";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { waitWhile } from "./usePluginActions";

const NONE_UNLOADED: ReadonlySet<string> = new Set();

function StartupDescription({
  status,
  canRetry,
}: Pick<NonNullable<ServerFeaturePlugin["startup"]>, "status" | "canRetry">) {
  switch (status) {
    case "starting":
      return <T>Still starting. It becomes available here when it is ready.</T>;
    case "waiting":
      return <T>Waiting for another plugin it depends on.</T>;
    case "failed":
      return canRetry ? (
        <T>
          Did not start. If it needs setup on this environment, finish that and restart T3 Code. The
          server log shows which step failed.
        </T>
      ) : (
        <T>Did not start. Restart T3 Code to try again.</T>
      );
    case "changed":
      return <T>Changed while it was starting. Restart T3 Code to apply the change.</T>;
  }
}

/** One plugin as its row shows it, from the server's list or a native client's section data. */
export type StartupRowPlugin = Pick<ServerFeaturePlugin, "pluginId" | "releaseId" | "available"> & {
  readonly title?: string | undefined;
  readonly startup?:
    | Pick<NonNullable<ServerFeaturePlugin["startup"]>, "status" | "canRetry">
    | undefined;
  /** Whether the catalog names its website, which `onOpenWebsite` opens. */
  readonly hasHomepage?: boolean;
};

/** The plugins that need attention: not usable yet, or started after this page loaded. */
export function FeatureStartupRows({
  plugins,
  unloaded,
  busy,
  onRetry,
  onReload,
  onOpenWebsite,
}: {
  readonly plugins: ReadonlyArray<StartupRowPlugin>;
  /** Keys of the releases this page can only pick up by reloading. */
  readonly unloaded: ReadonlySet<string>;
  readonly busy: boolean;
  /** Absent when this connection may not start plugins. */
  readonly onRetry: ((pluginId: string) => void) | undefined;
  readonly onReload: () => void;
  readonly onOpenWebsite?: (pluginId: string) => void;
}) {
  const gt = useGT();
  return plugins.map((plugin) => {
    const { pluginId, title, startup, available, hasHomepage } = plugin;
    if (!startup && available && !unloaded.has(featureKey(plugin))) return null;
    return (
      <SettingsRow
        key={pluginId}
        title={title ?? pluginId}
        status={title && pluginId}
        description={
          startup ? (
            <StartupDescription {...startup} />
          ) : available ? (
            <T>Ready. Reload to use it here.</T>
          ) : (
            <T>This environment can't run it. The server log says why.</T>
          )
        }
        control={
          available ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Reload to use ${{ plugin: title ?? pluginId }}`}
              onClick={onReload}
            >
              <T>Reload</T>
            </Button>
          ) : !startup || startup.status === "failed" ? (
            <>
              {hasHomepage && onOpenWebsite ? (
                <Button size="xs" variant="ghost-muted" onClick={() => onOpenWebsite(pluginId)}>
                  <T context="link to a plugin's website">Website</T>
                  <ExternalLinkIcon aria-hidden />
                </Button>
              ) : null}
              {startup?.canRetry && onRetry ? (
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt`Try again: ${{ plugin: title ?? pluginId }}`}
                  {...waitWhile(busy, () => onRetry(pluginId))}
                >
                  <T>Try again</T>
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      />
    );
  });
}

/** App plugins on this environment that are selected but not usable here yet, with the way back. */
export function FeatureStartupSection({
  environmentId,
  catalog,
  pluginId,
  onError,
}: {
  readonly environmentId: EnvironmentId;
  readonly catalog: PluginCatalog;
  readonly onError: (title: string, message: string) => void;
  /** Only this plugin, on its own page. */
  readonly pluginId?: string;
}) {
  const gt = useGT();
  const toResult = useCommandResult();
  const command = serverEnvironment.manageFeatureCompanions;
  const canRetry = useAtomValue(command.permissionAtom(environmentId));
  const manage = useAtomCommand(command, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const plugins = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.featurePlugins,
  );
  const unloaded = AsyncResult.getOrElse(
    useAtomValue(
      unloadedFeaturesAtom(
        plugins?.flatMap((plugin) => (plugin.available ? [featureKey(plugin)] : [])).join() ?? "",
      ),
    ),
    () => NONE_UNLOADED,
  );
  const waiting = pluginsNeedingAttention(
    plugins,
    catalog,
    (plugin) => unloaded.has(featureKey(plugin)),
    pluginId,
  );
  if (waiting.length === 0) return null;
  const retry = async (id: string) => {
    setBusy(true);
    const result = toResult(
      await manage({ environmentId, input: { action: "retry", pluginId: id } }),
    );
    setBusy(false);
    if (!result.ok) onError(gt`Could not start the plugin.`, result.message);
  };
  return (
    <SettingsSection id="plugins-startup" title={gt`Needs attention`}>
      <FeatureStartupRows
        plugins={waiting.map((plugin) => ({ ...plugin, hasHomepage: !!plugin.homepage }))}
        unloaded={unloaded}
        busy={busy}
        onRetry={canRetry ? (id) => void retry(id) : undefined}
        onReload={() => window.location.reload()}
        onOpenWebsite={(id) => {
          const homepage = waiting.find((plugin) => plugin.pluginId === id)?.homepage;
          if (homepage) void ensureLocalApi().shell.openExternal(homepage);
        }}
      />
    </SettingsSection>
  );
}
