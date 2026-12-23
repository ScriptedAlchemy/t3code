import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, PluginCatalog, ServerFeaturePlugin } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { featureKey, unloadedFeaturesAtom } from "../../federation/unloadedFeatures";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useCommandResult } from "./pluginCatalog";
import { SettingsRow, SettingsSection } from "./settingsLayout";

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
        <T>Did not start. The server log shows which step failed.</T>
      ) : (
        <T>Did not start. Restart T3 Code to try again.</T>
      );
    case "changed":
      return <T>Changed while it was starting. Restart T3 Code to apply the change.</T>;
  }
}

/** The plugins that need attention: not started yet, or started after this page loaded. */
export function FeatureStartupRows({
  plugins,
  unloaded,
  busy,
  onRetry,
  onReload,
}: {
  readonly plugins: ReadonlyArray<ServerFeaturePlugin>;
  /** Keys of the releases this page can only pick up by reloading. */
  readonly unloaded: ReadonlySet<string>;
  readonly busy: boolean;
  /** Absent when this connection may not start plugins. */
  readonly onRetry: ((pluginId: string) => void) | undefined;
  readonly onReload: () => void;
}) {
  return plugins.map((plugin) => {
    const { pluginId, title, startup, available } = plugin;
    if (!startup && !(available && unloaded.has(featureKey(plugin)))) return null;
    return (
      <SettingsRow
        key={pluginId}
        title={title ?? pluginId}
        status={title && pluginId}
        description={
          startup ? <StartupDescription {...startup} /> : <T>Ready. Reload to use it here.</T>
        }
        control={
          !startup ? (
            <Button size="xs" variant="outline" onClick={onReload}>
              <T>Reload</T>
            </Button>
          ) : startup.canRetry && onRetry ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onRetry(pluginId)}>
              <T>Try again</T>
            </Button>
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
}: {
  readonly environmentId: EnvironmentId;
  readonly catalog: PluginCatalog;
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
  const waiting = (plugins ?? []).flatMap((plugin) => {
    if (pluginId !== undefined && plugin.pluginId !== pluginId) return [];
    if (!plugin.startup && !(plugin.available && unloaded.has(featureKey(plugin)))) return [];
    const title = catalog.plugins.find((entry) => entry.pluginId === plugin.pluginId)?.title;
    return [title ? { ...plugin, title } : plugin];
  });
  if (waiting.length === 0) return null;
  const retry = async (id: string) => {
    setBusy(true);
    const result = toResult(
      await manage({ environmentId, input: { action: "retry", pluginId: id } }),
    );
    setBusy(false);
    if (!result.ok)
      toastManager.add({
        type: "error",
        title: gt`Could not start the plugin.`,
        description: result.message,
      });
  };
  return (
    <SettingsSection id="plugins-startup" title={gt`Needs attention`}>
      <FeatureStartupRows
        plugins={waiting}
        unloaded={unloaded}
        busy={busy}
        onRetry={canRetry ? (id) => void retry(id) : undefined}
        onReload={() => window.location.reload()}
      />
    </SettingsSection>
  );
}
