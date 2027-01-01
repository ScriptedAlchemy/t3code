import type {
  SettingsSectionAction,
  SettingsSectionBody as Body,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import {
  ACCOUNT_LINK_CLASSNAME,
  AccountChevron,
  PluginAccountsSection,
} from "../components/settings/PluginAccounts";
import { FeatureStartupRows } from "../components/settings/FeatureStartupRows";
import { PluginPlaces } from "../components/settings/PluginPlaces";
import { SessionlessSettings } from "../components/settings/SessionlessSettings";
import { SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";

type Act = (action: SettingsSectionAction) => Promise<unknown>;

const NONE_UNLOADED: ReadonlySet<string> = new Set();
/**
 * Retry outcomes the client already settled with its user: it explained a failure itself, the user
 * turned its question down, or a question was already open or declined on this page.
 */
const SETTLED_BY_CLIENT: ReadonlySet<unknown> = new Set(["failed", "declined", "busy"]);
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
      ) : props.body._tag === "plugin-accounts" ? (
        <PluginAccounts body={props.body} act={props.act} />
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
    // A refusal or a broken request shows here; the client speaks for everything else.
    const outcome = result as { readonly ok?: unknown; readonly code?: unknown } | undefined;
    if (outcome?.ok !== true && !SETTLED_BY_CLIENT.has(outcome?.code)) setFailed(true);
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

type AccountsBody = Extract<Body, { readonly _tag: "plugin-accounts" }>;

/** A provider plugin's accounts; each opens in the client's Providers, which connects it natively. */
function PluginAccounts({ body, act }: { readonly body: AccountsBody; readonly act: Act }) {
  const open = (instanceId: string) => void act({ _tag: "openAccount", instanceId });
  return (
    <PluginAccountsSection
      state={{ ...body, hasConnectable: body.connectable.length > 0 }}
      headerAction={
        body.connectable.length > 0 && !body.needsSetup && body.active ? (
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="ghost-muted" />}>
              <PlusIcon />
              <T>Connect an account</T>
            </MenuTrigger>
            <MenuPopup align="end">
              {body.connectable.map((entry) => (
                <MenuItem key={entry.instanceId} onClick={() => open(entry.instanceId)}>
                  {entry.name}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : body.addsProvider && body.active ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void act({ _tag: "openProviders" })}
          >
            <T>Open Providers</T>
          </Button>
        ) : null
      }
      renderAccount={({ instanceId, name }) => (
        <button type="button" className={ACCOUNT_LINK_CLASSNAME} onClick={() => open(instanceId)}>
          {name}
          <AccountChevron />
        </button>
      )}
    />
  );
}
