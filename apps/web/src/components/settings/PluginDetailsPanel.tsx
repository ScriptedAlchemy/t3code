import { useAtomValue } from "@effect/atom-react";
import { EXTERNAL_HISTORY_PLUGIN_ID } from "@t3tools/client-runtime/externalHistory";
import { MODEL_EVALUATIONS_PLUGIN_ID } from "@t3tools/client-runtime/modelEvaluations";
import { Link, useNavigate } from "@tanstack/react-router";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  getProviderPluginClients,
  isProviderPreparationLocked,
} from "@t3tools/client-runtime/provider-plugins";
import {
  supportsPluginGeneration,
  usesPluginGeneration,
} from "@t3tools/client-runtime/pluginGeneration";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginInstalledRelease,
} from "@t3tools/contracts/pluginCatalog";
import { readProviderPreparationSelection } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  PlusIcon,
  RotateCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { looksLikeAnotherName } from "@t3tools/shared/displayText";
import { ensureLocalApi } from "~/localApi";

import { useUiCompositionValue } from "../../federation/uiComposition";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PageUnavailable } from "../plugins/PluginPageSurface";
import { PluginSettingsPage } from "../plugins/PluginSettingsPage";
import { useSettingsPages } from "../plugins/pluginPageSettings";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { ExternalHistorySettings } from "./ContextSettings";
import { FeatureStartupSection } from "./FeatureStartupRows";
import { ModelEvaluationSettings } from "./ModelEvaluationSettings";
import { readCodexSetupMode } from "@t3tools/client-runtime/provider-instance-settings";
import { PeekabooAccessSettings, type PeekabooPluginState } from "./PeekabooAccessSettings";
import { PluginModelUse } from "./PluginGenerationSettings";
import { HostDrawnSettingsPage, PluginScreens } from "./PluginScreens";
import { PluginModelRoles } from "./PluginModelRoles";
import { pluginWithModelRoles } from "./PluginModelRoles.logic";
import {
  OfficialBadge,
  PluginIcon,
  PluginLoadError,
  PluginNotices,
  PluginStateBadge,
} from "./PluginNotices";
import { PluginOptionNames, PluginSettingsForm } from "./PluginSettingsForm";
import { PluginToolApprovals } from "./PluginToolApprovals";
import { SkillsLibrarySettings } from "./SkillsLibrarySettings";
import { pluginHostSurface } from "@t3tools/client-runtime/pluginCatalog/screens";
import {
  isRunning,
  usePluginCatalog,
  usePluginEnvironment,
  usePluginSettings,
} from "./pluginCatalog";
import {
  findCatalogPlugin,
  agentToolAccess,
  declaredAgentTools,
  getsNoUpdates,
  isOfficialPlugin,
  PEEKABOO_PLUGIN_ID,
  pluginDisplayText,
  pluginHomepage,
  pluginOrigin,
  pluginReleaseMismatch,
  SKILLS_LIBRARY_PLUGIN_ID,
} from "@t3tools/client-runtime/pluginCatalog";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";
import { installKey, usePluginActions, waitWhile, type PluginActions } from "./usePluginActions";
import { useToolsSettingsEnvironments } from "./useAvailableSettingsSearchItems";

type InstalledPlugin = PluginCatalogEntry & {
  readonly installed: PluginInstalledRelease;
};

interface PluginDetailsProps {
  readonly pluginId: string;
  /** The registry whose listing to show while the plugin is not installed. */
  readonly source: string | undefined;
  /** The plugin's settings page a link names. It alone gets the thread and result below. */
  readonly page: string | undefined;
  readonly projectId: ProjectId | undefined;
  readonly threadId: ThreadId | undefined;
  readonly resultKey: string | undefined;
}

export function PluginDetailsPanel(props: PluginDetailsProps) {
  const environment = usePluginEnvironment();
  if (!environment) {
    return (
      <SettingsPageContainer>
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          <T>Connect an environment to see its plugins.</T>
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      {environment.serverConfig?.environment.capabilities.pluginCatalog === true ? (
        <PluginDetails {...props} environment={environment} />
      ) : (
        <>
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            <T>
              Update T3 Code on <Var>{environment.label}</Var> to manage its plugins here.
            </T>
          </p>
          <PluginOptions {...props} environment={environment} />
        </>
      )}
    </SettingsPageContainer>
  );
}

type ScopedProps = PluginDetailsProps & { readonly environment: EnvironmentPresentation };

function PluginDetails(props: ScopedProps) {
  const { pluginId, environment } = props;
  const { environmentId, label } = environment;
  const api = usePluginCatalog(environmentId);
  const actions = usePluginActions(api, label);
  const { catalog } = api;
  if (!catalog) {
    return api.error ? (
      <PluginLoadError message={api.error} retrying={api.isLoading} onRetry={api.retry} />
    ) : (
      <LoadingPlugin />
    );
  }
  const plugin = findCatalogPlugin(catalog, pluginId, props.source);
  if (!plugin) {
    return (
      <>
        <PluginNotices
          actions={actions}
          catalog={catalog}
          canChange={api.canChange}
          environmentId={environmentId}
          environmentLabel={label}
          busy={api.pending !== null}
        />
        {findCatalogPlugin(catalog, pluginId) ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
            <p>
              <T>
                <Var>{label}</Var> doesn't get this plugin from the source in this link, but another
                source lists it.
              </T>
            </p>
            <Button
              size="xs"
              variant="outline"
              render={
                <Link
                  to="/settings/plugins/$"
                  params={{ _splat: pluginId }}
                  search={{ source: undefined }}
                />
              }
            >
              <T>Show the other listing</T>
            </Button>
          </div>
        ) : (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            <T>
              This plugin isn't installed on <Var>{label}</Var>, and none of its sources list it.
            </T>
          </p>
        )}
        <PluginOptions {...props} peekabooPlugin="absent" />
      </>
    );
  }
  return (
    <>
      <PluginNotices
        actions={actions}
        catalog={catalog}
        canChange={api.canChange}
        environmentId={environmentId}
        environmentLabel={label}
        busy={api.pending !== null}
        kind={plugin.kind}
      />
      <PluginSummary
        catalog={catalog}
        plugin={plugin}
        api={api}
        actions={actions}
        environmentLabel={label}
      />
      <FeatureStartupSection
        environmentId={environmentId}
        catalog={catalog}
        pluginId={pluginId}
        onError={actions.reportError}
      />
      {plugin.installed ? (
        <InstalledPluginOptions
          {...props}
          catalog={catalog}
          plugin={{ ...plugin, installed: plugin.installed }}
          actions={actions}
          busy={api.pending !== null}
          disabled={!api.canChange || catalog.overridden[plugin.kind]}
        />
      ) : pluginId === PEEKABOO_PLUGIN_ID ? (
        // Access outlives the plugin, so it can still be turned off here.
        <PluginOptions {...props} peekabooPlugin="absent" />
      ) : null}
      {!plugin.installed && !plugin.available?.problem && api.canChange ? (
        <BeforeInstalling environmentLabel={label} />
      ) : null}
      {actions.dialog}
    </>
  );
}

function LoadingPlugin() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading plugin…`} className="space-y-2.5 px-3 sm:px-4">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-4 w-96 max-w-full" />
      <Skeleton className="h-3 w-56 max-w-full" />
    </div>
  );
}

function BeforeInstalling({ environmentLabel }: { readonly environmentLabel: string }) {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Before you install`}>
      <SettingsRow
        title={gt`Full access`}
        description={
          <T>
            Plugins can read, change and run anything T3 Code can on <Var>{environmentLabel}</Var>.
            Install only from publishers you trust.
          </T>
        }
      />
      <SettingsRow
        title={gt`Restart needed`}
        description={
          <T>
            The plugin starts after you restart T3 Code on <Var>{environmentLabel}</Var>. If it has
            options, you set them on this page.
          </T>
        }
      />
    </SettingsSection>
  );
}

function PluginSummary({
  catalog,
  plugin,
  api,
  actions,
  environmentLabel,
}: {
  readonly catalog: PluginCatalog;
  readonly plugin: PluginCatalogEntry;
  readonly api: ReturnType<typeof usePluginCatalog>;
  readonly actions: PluginActions;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const { installed, available } = plugin;
  const homepage = pluginHomepage(plugin.homepage);
  const busy = api.pending !== null;
  const locked = catalog.overridden[plugin.kind];
  const installing = api.pending === installKey(plugin);
  const from = installed?.source;
  const facts = [
    plugin.publisher ? gt`By ${{ publisher: plugin.publisher }}` : null,
    ...pluginOrigin(catalog, plugin),
  ].filter((fact) => fact !== null);
  return (
    <SettingsSearchTarget
      id="plugin-summary"
      className="space-y-4 rounded-xl wrap-anywhere outline-none"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-3 sm:px-4">
        <PluginIcon kind={plugin.kind} icon={plugin.icon} className="size-14 rounded-xl" />
        <div className="min-w-0 flex-1 basis-64 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">{plugin.title}</h2>
            {isOfficialPlugin(catalog, plugin) ? <OfficialBadge /> : null}
            <PluginStateBadge plugin={plugin} />
          </div>
          <p className="text-pretty text-sm">{plugin.description}</p>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {facts.join(" · ")}
            {homepage ? (
              <Button
                size="micro"
                variant="ghost-muted"
                title={homepage}
                onClick={() => void ensureLocalApi().shell.openExternal(homepage)}
              >
                <T context="link to a plugin's website">Website</T>
                <ExternalLinkIcon aria-hidden />
              </Button>
            ) : null}
          </p>
        </div>
        {api.canChange ? (
          <div className="flex items-center gap-2">
            {installed ? (
              <>
                <Button
                  size="sm"
                  variant="ghost-muted"
                  disabled={locked}
                  {...waitWhile(busy, () => actions.uninstall(plugin))}
                >
                  <T>Uninstall</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  {...waitWhile(busy, () =>
                    installed.enabled ? actions.disable(plugin) : actions.enable(plugin),
                  )}
                >
                  {installed.enabled ? gt`Disable` : gt`Enable`}
                </Button>
              </>
            ) : available && available.problem === undefined ? (
              <Button
                size="sm"
                disabled={locked}
                {...waitWhile(busy, () => actions.install(plugin))}
              >
                {installing ? gt`Installing…` : gt({ context: "verb, installs a plugin" })`Install`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {installed?.unavailable ? (
        <Notice title={gt`This plugin couldn't start`}>{installed.unavailable}</Notice>
      ) : null}
      {plugin.accountRequest ? (
        <AccountRequestNotice
          request={plugin.accountRequest}
          environmentLabel={environmentLabel}
          busy={busy}
          disabled={locked}
          onAllow={api.canChange ? () => actions.allowAccounts(plugin) : undefined}
        />
      ) : null}
      {!installed && available?.problem ? (
        <Notice title={gt`This plugin can't run on ${{ environment: environmentLabel }}`}>
          {available.problem}
        </Notice>
      ) : null}
      {installed && available?.problem && available.digest !== installed.digest ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>{available.releaseId}</AlertTitle>
          <AlertDescription>{available.problem}</AlertDescription>
        </Alert>
      ) : installed && plugin.update !== "none" && available ? (
        <Alert variant={plugin.update === "digest-changed" ? "warning" : "default"}>
          {plugin.update === "digest-changed" ? <TriangleAlertIcon /> : null}
          <AlertTitle>
            {plugin.update === "digest-changed"
              ? gt`The files of this version changed`
              : gt`Version ${{ version: available.releaseId }} is available`}
          </AlertTitle>
          {plugin.update === "digest-changed" ? (
            <AlertDescription>
              <T>
                The source now offers different files under the version you installed. Your copy has
                not changed.
              </T>
            </AlertDescription>
          ) : null}
          {api.canChange ? (
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                disabled={locked || available.problem !== undefined}
                {...waitWhile(busy, () => actions.update(plugin))}
              >
                {installing
                  ? gt`Updating…`
                  : plugin.update === "digest-changed"
                    ? gt`Review`
                    : gt`Update`}
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ) : null}
      {from?.type === "url" ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          <T>Added from an address. Its publisher can change the code there at any time.</T>
        </p>
      ) : null}
      {getsNoUpdates(plugin) ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          {from?.type === "registry" ? (
            <T>
              <Var>{pluginDisplayText(from.name)}</Var> was removed or turned off, so this plugin
              doesn't get updates.
            </T>
          ) : (
            <T>This plugin was installed from local files, so it doesn't get updates.</T>
          )}
        </p>
      ) : null}
    </SettingsSearchTarget>
  );
}

function Notice({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <Alert variant="error">
      <TriangleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

type RequestSource = NonNullable<PluginCatalogEntry["accountRequest"]>["previous"];

/** A registry chooses its own name, so the address comes first and names are only what it says. */
function SourceFacts({
  source: { origin, publisher, url },
  registry,
}: {
  readonly source: NonNullable<RequestSource>;
  readonly registry?: string | undefined;
}) {
  const gt = useGT();
  return (
    <div>
      {url ? (
        <p className="font-medium">{url}</p>
      ) : origin === "local" ? (
        <p>{gt`Installed from a local copy.`}</p>
      ) : origin === "unknown" ? (
        <p>{gt`T3 Code cannot tell where this copy came from.`}</p>
      ) : null}
      {publisher ? <p>{gt`Publisher: ${{ publisher }}`}</p> : null}
      {registry ? <p>{gt`Name of the registry: ${{ registry }}`}</p> : null}
      {[publisher, registry].some((name) => name && looksLikeAnotherName(name)) ? (
        <p className="font-medium">
          {gt`A name here uses letters from another alphabet that look like others. Check the address.`}
        </p>
      ) : null}
    </div>
  );
}

/** T3 Code doesn't load a plugin from a new source until the user lets it use saved accounts. */
function AccountRequestNotice({
  request,
  environmentLabel,
  busy,
  disabled,
  onAllow,
}: {
  readonly request: NonNullable<PluginCatalogEntry["accountRequest"]>;
  readonly environmentLabel: string;
  readonly busy: boolean;
  readonly disabled: boolean;
  /** Absent when this connection may not change plugins. */
  readonly onAllow: (() => void) | undefined;
}) {
  const gt = useGT();
  const { registry, previous } = request;
  const names = request.accounts.join(", ");
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <TriangleAlertIcon />
      <AlertTitle>{gt`This plugin comes from a new source`}</AlertTitle>
      <AlertDescription className="min-w-0 break-words">
        <p>
          <T>
            T3 Code does not run it or give it your existing accounts until you allow it. Its code
            then runs in T3 Code on <Var>{environmentLabel}</Var> with full access.
          </T>
        </p>
        <SourceFacts source={request} registry={registry} />
        {previous ? (
          <div>
            <p>
              <T>Before, this plugin came from:</T>
            </p>
            {previous.origin === "local" && request.origin === "local" ? (
              <p>{gt`A local copy with other files.`}</p>
            ) : (
              <SourceFacts source={previous} />
            )}
          </div>
        ) : null}
        {names ? <p>{gt`Accounts: ${{ names }}`}</p> : null}
      </AlertDescription>
      {onAllow ? (
        <AlertAction>
          <Button size="xs" variant="outline" disabled={disabled} {...waitWhile(busy, onAllow)}>
            {gt`Allow accounts`}
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

/**
 * What T3 Code itself keeps for a plugin. The Plugins page has these for several environments at
 * once; here they are beside the plugin whose description sends people looking for them.
 */
function HostSettings({ pluginId }: { readonly pluginId: string }) {
  switch (pluginId) {
    case EXTERNAL_HISTORY_PLUGIN_ID:
      return <ExternalHistorySettings />;
    case MODEL_EVALUATIONS_PLUGIN_ID:
      return <ModelEvaluationSettings />;
    case SKILLS_LIBRARY_PLUGIN_ID:
      return <SkillsLibrarySettings />;
    default:
      return null;
  }
}

const HAS_HOST_SETTINGS = new Set([
  EXTERNAL_HISTORY_PLUGIN_ID,
  MODEL_EVALUATIONS_PLUGIN_ID,
  SKILLS_LIBRARY_PLUGIN_ID,
]);

function InstalledPluginOptions(
  props: ScopedProps & {
    readonly catalog: PluginCatalog;
    readonly plugin: InstalledPlugin;
    readonly actions: PluginActions;
    readonly busy: boolean;
    readonly disabled: boolean;
  },
) {
  const { catalog, plugin, actions, busy, disabled, environment } = props;
  const gt = useGT();
  const pages = useSettingsPages().filter((page) => page.pluginId === plugin.pluginId);
  const mismatch = pluginReleaseMismatch(
    plugin.pluginId,
    environment.serverConfig?.providerPlugins,
    getProviderPluginClients(),
  );
  const { enabled } = plugin.installed;
  const m = useMessages();
  const tools = plugin.agentTools ?? [];
  const editors = plugin.composerEditors ?? [];
  const footers = plugin.composerFooters ?? [];
  const intelligence = plugin.intelligence ?? [];
  const { serverConfig, environmentId } = environment;
  const usesModels =
    supportsPluginGeneration(serverConfig) && usesPluginGeneration(serverConfig, plugin.pluginId);
  const withModelRoles = pluginWithModelRoles(serverConfig, plugin.pluginId);
  const { screens, settingsPages } = pluginHostSurface(serverConfig, plugin.pluginId);
  const places = usePluginPlaces(plugin.pluginId);
  // Each hides itself while the plugin does not run.
  const hostSettings = isRunning(plugin) && HAS_HOST_SETTINGS.has(plugin.pluginId);
  const hasOptions =
    hostSettings ||
    pages.length > 0 ||
    screens.length > 0 ||
    settingsPages.length > 0 ||
    withModelRoles !== undefined ||
    usesModels ||
    plugin.hasSettings ||
    editors.length > 0 ||
    footers.length > 0 ||
    tools.length > 0 ||
    intelligence.length > 0 ||
    plugin.pluginId === PEEKABOO_PLUGIN_ID;
  return (
    <>
      {mismatch && !catalog.restartRequired ? (
        <Alert variant="info">
          <RotateCwIcon />
          <AlertTitle>{gt`Reload to use this plugin here`}</AlertTitle>
          <AlertDescription>
            {mismatch.appRelease === null ? (
              <T>
                <Var>{environment.label}</Var> runs this plugin, but this app hasn't loaded it. If
                reloading doesn't help, install the plugin on the machine that serves the app.
              </T>
            ) : (
              <T>
                <Var>{environment.label}</Var> runs version <Var>{mismatch.serverRelease}</Var> and
                this app has <Var>{mismatch.appRelease}</Var>. Its accounts stay unavailable until
                both use the same version.
              </T>
            )}
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
              <T>Reload</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {enabled ? <PluginPlaces {...places} /> : null}
      {hostSettings ? <HostSettings pluginId={plugin.pluginId} /> : null}
      {tools.length > 0 ? (
        <details className="px-3 text-sm sm:px-4">
          <summary className="cursor-pointer font-medium">
            {m(declaredAgentTools)} <span className="text-muted-foreground">({tools.length})</span>
          </summary>
          <ul className="mt-2 divide-y divide-border">
            {tools.map((tool) => (
              <li
                key={tool.name}
                className="flex flex-wrap items-baseline justify-between gap-x-3 py-2"
              >
                <div className="min-w-0 wrap-anywhere">
                  <div>{tool.title}</div>
                  <code className="select-text text-xs text-muted-foreground">{tool.name}</code>
                </div>
                <span className="text-xs text-muted-foreground">{agentToolAccess(tool, m)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {intelligence.length > 0 ? (
        <SettingsSection
          id="plugin-intelligence"
          title={gt`Project intelligence`}
          description={gt`Changes apply to all projects after restart. If this plugin is disabled, the features you select here will be unavailable.`}
        >
          {intelligence.map(({ capability, selected, overridden }) => {
            const title = {
              code: gt`Code search in drafts and threads`,
            }[capability];
            return (
              <SettingsRow
                key={capability}
                title={title}
                description={
                  overridden ? gt`An environment variable controls this setting.` : undefined
                }
                control={
                  <Switch
                    checked={selected}
                    disabled={
                      disabled ||
                      overridden ||
                      (!selected && (!enabled || !!plugin.installed.unavailable))
                    }
                    readOnly={busy}
                    aria-label={title}
                    onCheckedChange={(next) =>
                      void actions.run({
                        action: "setIntelligencePlugin",
                        pluginId: plugin.pluginId,
                        capability,
                        selected: next,
                      })
                    }
                  />
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {editors.length > 0 || footers.length > 0 ? (
        <SettingsSection
          id="plugin-composer-editor"
          title={gt`Composer`}
          description={gt`Changes here start after a restart.`}
        >
          {editors.map(({ id, selected }) => (
            <SettingsRow
              key={id}
              title={gt`Use this plugin's editor`}
              description={
                editors.length > 1
                  ? gt`${{ editor: id.slice(id.lastIndexOf("/") + 1) }} replaces the built-in message editor.`
                  : gt`Replaces the built-in message editor.`
              }
              control={
                <Switch
                  checked={selected}
                  disabled={disabled || (!enabled && !selected)}
                  readOnly={busy}
                  aria-label={gt`Use this plugin's editor`}
                  onCheckedChange={(next) =>
                    void actions.run({ action: "setComposerEditor", id: next ? id : null })
                  }
                />
              }
            />
          ))}
          {footers.map(({ id, selected }) => (
            <SettingsRow
              key={id}
              title={gt`Use this plugin's footer`}
              description={
                footers.length > 1
                  ? gt`${{ footer: id.slice(id.lastIndexOf("/") + 1) }} replaces the built-in composer footer.`
                  : gt`Replaces the built-in composer footer.`
              }
              control={
                <Switch
                  checked={selected}
                  disabled={disabled || (!enabled && !selected)}
                  readOnly={busy}
                  aria-label={gt`Use this plugin's footer`}
                  onCheckedChange={(next) =>
                    void actions.run({ action: "setComposerFooter", id: next ? id : null })
                  }
                />
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {plugin.kind === "provider" ? (
        <ProviderPluginOptions
          plugin={plugin}
          environmentId={environment.environmentId}
          restartRequired={catalog.restartRequired}
          actions={actions}
        />
      ) : null}
      <PluginScreens environment={environment} pluginId={plugin.pluginId} />
      <PluginOptions {...props} peekabooPlugin={enabled ? "enabled" : "disabled"} />
      {settingsPages
        // This app draws a page itself while it has not loaded the plugin's own.
        .filter((page) => !pages.some(({ id }) => id === page.id))
        .map((page) => (
          <HostDrawnSettingsPage
            key={page.id}
            environmentId={environmentId}
            page={page}
            onProblem={(message) => actions.reportError(gt`Could not save this option`, message)}
          />
        ))}
      {withModelRoles ? (
        <PluginModelRoles plugin={withModelRoles} environment={environment} />
      ) : null}
      {usesModels ? (
        <PluginModelUse pluginId={plugin.pluginId} environmentId={environmentId} />
      ) : null}
      {plugin.kind === "feature" ? (
        <PluginToolApprovals pluginId={plugin.pluginId} environmentId={environmentId} />
      ) : null}
      {plugin.kind === "feature" &&
      pages.length === 0 &&
      settingsPages.length === 0 &&
      (!enabled || catalog.restartRequired) ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {enabled ? (
            <T>If this plugin has more options, they appear here after the restart.</T>
          ) : plugin.pluginId === PEEKABOO_PLUGIN_ID ? (
            <T>
              Disabling Peekaboo also turned off its access. After you enable the plugin and
              restart, turn access on again.
            </T>
          ) : (
            <T>Enable this plugin to change its options. Your saved options are kept.</T>
          )}
        </p>
      ) : !hasOptions && !hasPlaces(places) && plugin.kind === "feature" ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          <T>This plugin has no options.</T>
        </p>
      ) : null}
    </>
  );
}

/** Where a running plugin shows up outside Settings, for the places nothing else points to. */
function usePluginPlaces(pluginId: string) {
  const panels = useUiCompositionValue((snapshot) => snapshot.workspacePanels).filter(
    (panel) => panel.pluginId === pluginId,
  );
  const inComposer = useUiCompositionValue((snapshot) =>
    [...snapshot.toolbar, ...snapshot.decorators].some((entry) => entry.pluginId === pluginId),
  );
  return { panels, inComposer };
}

type Places = ReturnType<typeof usePluginPlaces>;

const hasPlaces = ({ panels, inComposer }: Places) => panels.length > 0 || inComposer;

function PluginPlaces(places: Places) {
  const gt = useGT();
  const { panels, inComposer } = places;
  if (!hasPlaces(places)) return null;
  return (
    <SettingsSection id="plugin-places" title={gt`Where to find it`}>
      {panels.map((panel) => (
        <SettingsRow
          key={panel.id}
          title={panel.title}
          description={gt`A panel in threads you have started. Open it with + in the right panel, or search for it in the command palette.`}
        />
      ))}
      {inComposer ? (
        <SettingsRow
          title={gt`Message editor`}
          description={gt`Adds controls below the text you write in a thread.`}
        />
      ) : null}
    </SettingsSection>
  );
}

/** The settings pages a plugin declares, and the access T3 Code keeps for Peekaboo. */
function PluginOptions({
  pluginId,
  page: targetPage,
  projectId,
  threadId,
  resultKey,
  environment,
  peekabooPlugin,
}: ScopedProps & { readonly peekabooPlugin?: PeekabooPluginState }) {
  const pages = useSettingsPages().filter((page) => page.pluginId === pluginId);
  const peekaboo = useToolsSettingsEnvironments().get("peekaboo-access");
  return (
    <>
      {targetPage !== undefined &&
      !pages.some((page) => page.id === targetPage) &&
      !pluginHostSurface(environment.serverConfig, pluginId).settingsPages.some(
        (page) => page.id === targetPage,
      ) ? (
        <PageUnavailable />
      ) : null}
      {pages.map((page) => {
        const target = page.id === targetPage || pages.length === 1;
        return (
          <section
            key={page.id}
            aria-label={page.title}
            className="space-y-2.5"
            ref={target && pages.length > 1 ? scrollToPage : undefined}
          >
            <h2 className="px-3 text-base font-semibold sm:px-4">{page.title}</h2>
            <PluginSettingsPage
              page={page}
              projectId={projectId}
              threadId={target ? threadId : undefined}
              resultKey={target ? resultKey : undefined}
            />
          </section>
        );
      })}
      {pluginId === PEEKABOO_PLUGIN_ID && peekaboo?.includes(environment.environmentId) ? (
        <PeekabooAccessSettings
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          plugin={peekabooPlugin}
        />
      ) : null}
    </>
  );
}

function scrollToPage(section: HTMLElement | null) {
  section?.scrollIntoView({ block: "start" });
}

const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/** A provider plugin's own options, then the accounts that use it. Those are set on each account. */
function ProviderPluginOptions({
  plugin,
  environmentId,
  restartRequired,
  actions,
}: {
  readonly plugin: InstalledPlugin;
  readonly environmentId: EnvironmentId;
  readonly restartRequired: boolean;
  readonly actions: PluginActions;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { pluginId } = plugin;
  // Its options come from the running plugin, and one that waits does not run.
  const active = plugin.installed.enabled && isRunning(plugin);
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers ?? NO_PROVIDERS,
  );
  // A plugin that brings a provider of its own gets new accounts instead of existing ones.
  const addsProvider = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) =>
      config?.providerPlugins?.some(
        (entry) => entry.pluginId === pluginId && entry.driverKinds.length > 0,
      ) === true,
  );
  const instances = useEnvironmentSettings(environmentId, (settings) => settings.providerInstances);
  const settingsApi = usePluginSettings(environmentId, pluginId);
  const entries = deriveProviderInstanceEntries(providers);
  const instanceOf = (instanceId: string) =>
    Object.entries(instances).find(([id]) => id === instanceId)?.[1];
  const selectionOf = (instanceId: string) =>
    readProviderPreparationSelection(instanceOf(instanceId)?.environment);
  const accountsUsing = (rowId: string) =>
    entries.flatMap((entry) =>
      selectionOf(entry.instanceId) === `${pluginId}#${rowId}` ? [entry.displayName] : [],
    );
  const prepares = new Set(
    providerClients.definitions.flatMap((definition) =>
      definition.preparations?.some((option) => option.pluginId === pluginId)
        ? [definition.driverKind]
        : [],
    ),
  );
  const used = new Set(plugin.usedBy.map(({ instanceId }) => instanceId));
  const managedPolicy = useManagedPolicy(environmentId);
  // Only accounts whose page offers the choice, or the link leads to a control that isn't there.
  const connectable = entries.filter(
    (entry) =>
      settingsApi.canChange &&
      prepares.has(entry.driverKind) &&
      !used.has(entry.instanceId) &&
      !managedPolicy?.lockedSettings.includes("providerInstances") &&
      !managedPolicy?.lockedSettings.includes(`providerInstances.${entry.instanceId}`) &&
      !isProviderPreparationLocked(managedPolicy, entry.driverKind) &&
      (entry.driverKind !== "codex" ||
        readCodexSetupMode(instanceOf(entry.instanceId)?.config) !== "managed"),
  );
  const lists =
    settingsApi.settings?.fields.flatMap((field) => (field.type === "list" ? [field.key] : [])) ??
    [];
  const needsSetup =
    lists.length > 0 && lists.every((id) => (settingsApi.settings?.lists[id] ?? []).length === 0);
  const accountSearch = (instanceId: string) => ({
    machine: environmentId,
    project: undefined,
    checkout: undefined,
    instanceId: entries.find((entry) => entry.instanceId === instanceId)?.instanceId,
  });
  return (
    <>
      {plugin.startsAfterRestart ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          <T>If this plugin has more options, they appear here after the restart.</T>
        </p>
      ) : null}
      {!plugin.hasSettings || !isRunning(plugin) ? null : settingsApi.canChange ? (
        <PluginSettingsForm
          environmentId={environmentId}
          api={settingsApi}
          active={active}
          restartRequired={restartRequired}
          actions={actions}
          accountsUsing={accountsUsing}
        />
      ) : (
        <PluginOptionNames
          environmentId={environmentId}
          pluginId={pluginId}
          active={plugin.installed.enabled}
        />
      )}
      <SettingsSection
        id="plugin-accounts"
        title={gt`Accounts`}
        description={
          addsProvider
            ? gt`You add and change these accounts in Providers.`
            : gt`Each account chooses its own connection in Providers.`
        }
        headerAction={
          connectable.length > 0 && !needsSetup && active ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost-muted" />}>
                <PlusIcon />
                <T>Connect an account</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {connectable.map((entry) => (
                  <MenuItem
                    key={entry.instanceId}
                    onClick={() =>
                      void navigate({
                        to: "/settings/providers",
                        search: accountSearch(entry.instanceId),
                        hash: "provider-preparation",
                        hashScrollIntoView: false,
                      })
                    }
                  >
                    {entry.displayName}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : addsProvider && active ? (
            <Button
              size="xs"
              variant="ghost-muted"
              render={
                <Link
                  to="/settings/providers"
                  search={{ machine: environmentId, project: undefined, checkout: undefined }}
                />
              }
            >
              <T>Open Providers</T>
            </Button>
          ) : null
        }
      >
        {plugin.usedBy.length === 0 ? (
          <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
            {!active || !settingsApi.canChange ? (
              <T>No accounts use this plugin.</T>
            ) : needsSetup ? (
              <T>Finish the options above first, then connect an account.</T>
            ) : restartRequired && connectable.length === 0 ? (
              <T>You can connect accounts after the restart.</T>
            ) : (
              <T>No accounts use this plugin yet.</T>
            )}
          </p>
        ) : (
          plugin.usedBy.map(({ instanceId, name }) => (
            <SettingsRow
              key={instanceId}
              className="relative pe-9 wrap-anywhere hover:bg-accent/30 sm:pe-10"
              title={
                <Link
                  to="/settings/providers"
                  search={accountSearch(instanceId)}
                  hash={selectionOf(instanceId) === undefined ? "" : "provider-preparation"}
                  hashScrollIntoView={false}
                  className="outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                >
                  {name}
                  <ChevronRightIcon
                    aria-hidden
                    className="absolute end-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground sm:end-4"
                  />
                </Link>
              }
            />
          ))
        )}
      </SettingsSection>
    </>
  );
}
