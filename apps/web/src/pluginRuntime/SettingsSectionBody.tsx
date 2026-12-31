import type {
  SettingsSectionAction,
  SettingsSectionBody as Body,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { useGT } from "gt-react";
import { useState } from "react";

import { FeatureStartupRows } from "../components/settings/FeatureStartupRows";
import { PluginPlaces } from "../components/settings/PluginPlaces";
import { SessionlessSettings } from "../components/settings/SessionlessSettings";
import { SettingsSection } from "../components/settings/settingsLayout";

type Act = (action: SettingsSectionAction) => Promise<unknown>;

const NONE_UNLOADED: ReadonlySet<string> = new Set();
// A native client composes every release it shows when it mounts the page, so none waits on one.
const noReload = () => {};

/**
 * A settings section a native client has no control for, drawn with web's own control from the
 * data the client sent. The control holds no credentials: each action goes back to the client.
 */
export function SettingsSectionBody(props: { readonly body: Body; readonly act: Act }) {
  return (
    <SessionlessSettings>
      {props.body._tag === "plugin-places" ? (
        <PluginPlaces {...props.body} openedFrom="mobile" />
      ) : (
        <PluginsStartup body={props.body} act={props.act} />
      )}
    </SessionlessSettings>
  );
}

type StartupBody = Extract<Body, { readonly _tag: "plugins-startup" }>;

function PluginsStartup({ body, act }: { readonly body: StartupBody; readonly act: Act }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (body.plugins.length === 0) return null;
  const retry = async (pluginId: string) => {
    setBusy(true);
    setFailed(false);
    const result = await act({ _tag: "retryPlugin", pluginId }).catch(() => undefined);
    setBusy(false);
    // The client already told the user why a retry it made failed; anything else shows here.
    const outcome = result as { readonly ok?: unknown; readonly code?: unknown } | undefined;
    if (outcome?.ok !== true && outcome?.code !== "failed") setFailed(true);
  };
  return (
    <SettingsSection id="plugins-startup" title={gt`Needs attention`}>
      <FeatureStartupRows
        plugins={body.plugins.map(
          ({ pluginId, releaseId, title, available, startup, hasHomepage }) => ({
            pluginId,
            releaseId,
            available,
            hasHomepage,
            ...(title !== null && { title }),
            ...(startup !== null && { startup }),
          }),
        )}
        unloaded={NONE_UNLOADED}
        busy={busy}
        onRetry={body.canRetry ? (pluginId) => void retry(pluginId) : undefined}
        onReload={noReload}
        onOpenWebsite={(pluginId) => void act({ _tag: "openPluginWebsite", pluginId })}
      />
      {failed ? (
        <p role="alert" className="px-4 py-3 text-xs text-destructive">
          {gt`Could not start the plugin.`}
        </p>
      ) : null}
    </SettingsSection>
  );
}
