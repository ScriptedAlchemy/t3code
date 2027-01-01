import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginCatalog,
  PluginCatalogEntry,
  PluginKind,
  PluginRegistryStatus,
} from "@t3tools/contracts/pluginCatalog";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChevronRightIcon, EllipsisIcon, SearchIcon } from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";

import { useSettingsPages } from "../plugins/pluginPageSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { AddPluginSourceDialog } from "./AddPluginSourceDialog";
import { ContextSettings } from "./ContextSettings";
import { FeatureStartupSection } from "./FeatureStartupRows";
import { ModelEvaluationSettings } from "./ModelEvaluationSettings";
import { PluginGenerationSettings } from "./PluginGenerationSettings";
import {
  OfficialBadge,
  PluginIcon,
  PluginLoadError,
  PluginNotices,
  PluginStateBadge,
} from "./PluginNotices";
import { usePluginCatalog, usePluginEnvironment } from "./pluginCatalog";
import {
  getsNoUpdates,
  isOfficialPlugin,
  pluginLists,
  pluginOrigin,
  pluginSource,
} from "@t3tools/client-runtime/pluginCatalog";
import { pluginChanges, pluginSourceChanges } from "@t3tools/client-runtime/pluginCatalog/actions";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SkillsLibrarySettings } from "./SkillsLibrarySettings";
import { installKey, usePluginActions, waitWhile, type PluginActions } from "./usePluginActions";

export function PluginsSettingsPanel() {
  const environment = usePluginEnvironment();
  const { connectedEnvironments, search } = useSettingsScope();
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
        <>
          {connectedEnvironments.length > 1 && !search.machine ? (
            <p className="px-3 text-sm text-muted-foreground sm:px-4">
              <T>
                Showing the plugins on <Var>{environment.label}</Var>. To see another environment's
                plugins, pick it above.
              </T>
            </p>
          ) : null}
          <PluginList
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
          >
            <PluginFeatureSettings />
          </PluginList>
        </>
      ) : (
        <>
          <UnmanagedPlugins environmentLabel={environment.label} />
          <PluginFeatureSettings />
        </>
      )}
    </SettingsPageContainer>
  );
}

/** Settings of features that T3 Code adds for plugins, whichever ones are installed. */
function PluginFeatureSettings() {
  return (
    <>
      <ContextSettings />
      <SkillsLibrarySettings />
      <PluginGenerationSettings />
      <ModelEvaluationSettings />
    </>
  );
}

/** A server that can't list plugins can still have loaded some with settings of their own. */
function UnmanagedPlugins({ environmentLabel }: { readonly environmentLabel: string }) {
  const gt = useGT();
  const pages = useSettingsPages();
  return (
    <>
      <p className="px-3 text-sm text-muted-foreground sm:px-4">
        <T>
          Update T3 Code on <Var>{environmentLabel}</Var> to manage its plugins here.
        </T>
      </p>
      {pages.length > 0 ? (
        <SettingsSection title={gt`Installed`}>
          {pages.map((page) => (
            <PluginRow key={page.id} pluginId={page.pluginId} kind="feature" title={page.title} />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

function PluginRow({
  pluginId,
  kind,
  icon,
  source,
  title,
  badge,
  description,
  status,
  children,
}: {
  readonly pluginId: string;
  readonly kind: PluginKind;
  readonly icon?: string | undefined;
  /** The registry of this listing. An installed plugin keeps it for when it is uninstalled. */
  readonly source?: string | undefined;
  readonly title: string;
  readonly badge?: ReactNode;
  readonly description?: string;
  readonly status?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <SettingsRow
      className="relative ps-16 pe-9 wrap-anywhere hover:bg-accent/30 sm:ps-18 sm:pe-10"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-2">
            <PluginIcon
              kind={kind}
              icon={icon}
              className="absolute start-3 top-3.5 size-10 sm:start-4"
            />
            <Link
              to="/settings/plugins/$"
              params={{ _splat: pluginId }}
              search={{ source }}
              className="outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
            >
              {title}
              <ChevronRightIcon
                aria-hidden
                className="absolute end-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground sm:end-4"
              />
            </Link>
          </span>
          {badge}
        </span>
      }
      description={description}
      status={status}
      control={
        children ? <div className="relative flex items-center gap-2">{children}</div> : undefined
      }
    />
  );
}

function PluginList({
  environmentId,
  environmentLabel,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Shown below the list, once its height is known: a link to one of these scrolls there. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const api = usePluginCatalog(environmentId);
  const actions = usePluginActions(api, environmentLabel, (plugin) => {
    void navigate({
      to: "/settings/plugins/$",
      params: { _splat: plugin.pluginId },
      search: { source: plugin.registryId },
    });
  });
  const { catalog } = api;
  if (!catalog) {
    return api.error ? (
      <>
        <PluginLoadError message={api.error} retrying={api.isLoading} onRetry={api.retry} />
        {children}
      </>
    ) : (
      <LoadingRows />
    );
  }
  const { installed, available } = pluginLists(catalog, query);
  const searching = query.trim().length > 0;
  const failing = catalog.registries.filter((registry) => registry.enabled && registry.problem);
  const canRollback = {
    provider: catalog.canRollback.provider && !catalog.overridden.provider,
    feature: catalog.canRollback.feature && !catalog.overridden.feature,
  };
  const busy = api.pending !== null;
  return (
    <>
      <PluginNotices
        actions={actions}
        catalog={catalog}
        canChange={api.canChange}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        busy={busy}
      />
      <FeatureStartupSection
        environmentId={environmentId}
        catalog={catalog}
        onError={actions.reportError}
      />
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          value={query}
          placeholder={gt`Search plugins`}
          aria-label={gt`Search plugins`}
          onChange={(event) => setQuery(event.target.value)}
        />
      </InputGroup>
      {searching && installed.length === 0 ? null : (
        <SettingsSection
          id="plugins"
          title={gt`Installed`}
          headerAction={
            <div className="-me-2 flex items-center gap-1">
              <Button
                size="xs"
                variant="ghost-muted"
                {...waitWhile(busy, () => void actions.checkForUpdates())}
              >
                <RefreshIcon refreshing={api.pending === "refresh"} />
                <T>Check for updates</T>
              </Button>
              {api.canChange && (canRollback.provider || canRollback.feature) ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`More plugin actions`}
                      />
                    }
                  >
                    <EllipsisIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {canRollback.provider ? (
                      <MenuItem disabled={busy} onClick={() => actions.rollback("provider")}>
                        <T>Roll back provider plugins</T>
                      </MenuItem>
                    ) : null}
                    {canRollback.feature ? (
                      <MenuItem disabled={busy} onClick={() => actions.rollback("feature")}>
                        <T>Roll back app plugins</T>
                      </MenuItem>
                    ) : null}
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          }
        >
          {installed.length === 0 ? (
            <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
              {api.canChange &&
              available.some(
                (plugin) => !catalog.overridden[plugin.kind] && !plugin.available?.problem,
              ) ? (
                <T>No plugins yet. Install one from the list below.</T>
              ) : (
                <T>No plugins installed.</T>
              )}
            </p>
          ) : (
            installed.map((plugin) => (
              <PluginRow
                key={plugin.pluginId}
                pluginId={plugin.pluginId}
                kind={plugin.kind}
                icon={plugin.icon}
                source={plugin.registryId}
                title={plugin.title}
                badge={
                  <>
                    <PluginStateBadge plugin={plugin} />
                    {getsNoUpdates(plugin) ? (
                      <Badge variant="outline">{gt`Gets no updates`}</Badge>
                    ) : null}
                  </>
                }
                description={plugin.description}
                status={plugin.installed?.unavailable ?? pluginOrigin(catalog, plugin).join(" · ")}
              >
                {api.canChange && pluginChanges(plugin).includes("update") ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={catalog.overridden[plugin.kind]}
                    aria-label={
                      api.pending === installKey(plugin)
                        ? gt`Updating ${{ plugin: plugin.title }}…`
                        : gt`Update ${{ plugin: plugin.title }}`
                    }
                    {...waitWhile(busy, () => actions.update(plugin))}
                  >
                    {api.pending === installKey(plugin) ? gt`Updating…` : gt`Update`}
                  </Button>
                ) : null}
              </PluginRow>
            ))
          )}
        </SettingsSection>
      )}
      <SettingsSection
        id="plugins-available"
        title={gt({ context: "plugins you can install" })`Available`}
        description={
          failing.length > 0 ? (
            <T>
              Some plugins may be missing because T3 Code couldn't read all of{" "}
              <Var>{failing.map(({ name }) => name).join(", ")}</Var>.
            </T>
          ) : undefined
        }
      >
        {available.length === 0 ? (
          <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
            {searching ? (
              installed.length > 0 ? (
                <T>No other plugins match your search.</T>
              ) : (
                <T>No plugins match your search.</T>
              )
            ) : catalog.registries.some((registry) => registry.enabled) ? (
              <T>Nothing else to install from your sources.</T>
            ) : api.canChange ? (
              <T>Turn on a source below to see plugins you can install.</T>
            ) : (
              <T>No sources are turned on.</T>
            )}
          </p>
        ) : (
          available.map((plugin) => (
            <AvailableRow
              key={`${plugin.registryId}:${plugin.pluginId}`}
              catalog={catalog}
              plugin={plugin}
              actions={actions}
              pending={api.pending}
              canChange={api.canChange}
            />
          ))
        )}
      </SettingsSection>
      {searching ? null : (
        <SettingsSection
          id="plugin-sources"
          title={gt`Sources`}
          description={
            <T>
              Where <Var>{environmentLabel}</Var> finds plugins and updates.
            </T>
          }
          headerAction={
            api.canChange ? (
              <AddPluginSourceDialog api={api} environmentLabel={environmentLabel} />
            ) : null
          }
        >
          {catalog.registries.map((registry) => (
            <SourceRow
              key={registry.id}
              registry={registry}
              installedCount={
                catalog.plugins.filter(
                  (plugin) => plugin.installed && plugin.registryId === registry.id,
                ).length
              }
              actions={actions}
              disabled={!api.canChange}
              checking={api.pending === "refresh"}
              busy={busy}
              onRetry={() => void actions.checkForUpdates()}
            />
          ))}
        </SettingsSection>
      )}
      {children}
      {actions.dialog}
    </>
  );
}

function LoadingRows() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading plugins`}>
      <SettingsSection title={gt`Installed`}>
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex gap-3 px-3 py-3.5 sm:gap-4 sm:px-4">
            <Skeleton className="size-10" />
            <div className="min-w-0 flex-1 space-y-2 pt-0.5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-72 max-w-full" />
            </div>
          </div>
        ))}
      </SettingsSection>
    </div>
  );
}

const AvailableRow = memo(function AvailableRow({
  catalog,
  plugin,
  actions,
  pending,
  canChange,
}: {
  readonly catalog: PluginCatalog;
  readonly plugin: PluginCatalogEntry;
  readonly actions: PluginActions;
  readonly pending: string | null;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const official = isOfficialPlugin(catalog, plugin);
  const source = pluginSource(catalog, plugin);
  const problem = plugin.available?.problem;
  return (
    <PluginRow
      pluginId={plugin.pluginId}
      kind={plugin.kind}
      icon={plugin.icon}
      source={plugin.registryId}
      title={plugin.title}
      badge={
        official ? (
          <OfficialBadge />
        ) : source ? (
          <span className="text-xs font-normal text-muted-foreground">{source}</span>
        ) : null
      }
      description={plugin.description}
      status={problem}
    >
      {canChange && pluginChanges(plugin).includes("install") ? (
        <Button
          size="xs"
          variant="outline"
          disabled={catalog.overridden[plugin.kind]}
          aria-label={
            pending === installKey(plugin)
              ? gt`Installing ${{ plugin: plugin.title }}…`
              : gt`Install ${{ plugin: plugin.title }}`
          }
          {...waitWhile(pending !== null, () => actions.install(plugin))}
        >
          {pending === installKey(plugin)
            ? gt`Installing…`
            : gt({ context: "verb, installs a plugin" })`Install`}
        </Button>
      ) : null}
    </PluginRow>
  );
});

function SourceRow({
  registry,
  installedCount,
  actions,
  disabled,
  checking,
  busy,
  onRetry,
}: {
  readonly registry: PluginRegistryStatus;
  readonly installedCount: number;
  readonly actions: PluginActions;
  readonly disabled: boolean;
  readonly checking: boolean;
  readonly busy: boolean;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const { id, name, url } = registry;
  const source = registry.official || !url ? name : `${name} · ${url}`;
  const changes = pluginSourceChanges(registry);
  const remove = () =>
    actions.ask({
      title: gt`Remove ${{ source: name }}?`,
      description: (
        <>
          <p className="mb-2">{url}</p>
          {installedCount > 0 ? (
            <T>Plugins you installed from it keep working, but they stop getting updates.</T>
          ) : (
            <T>Its plugins no longer appear here. You can add it again later.</T>
          )}
        </>
      ),
      confirm: gt`Remove`,
      focusAfter: "plugin-sources",
      run: () => actions.run({ action: "removeRegistry", id }, { done: gt`${{ source }} removed` }),
    });
  return (
    <SettingsRow
      className="wrap-anywhere"
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          {name}
          {registry.official ? <OfficialBadge /> : null}
        </span>
      }
      description={url ? <span className="break-all">{url}</span> : gt`Set outside T3 Code`}
      status={
        registry.enabled && registry.problem ? (
          <span role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
            {registry.problem}
            <Button
              size="micro"
              variant="ghost-muted"
              aria-label={checking ? gt`Checking ${{ source }}…` : gt`Try again: ${{ source }}`}
              {...waitWhile(busy, onRetry)}
            >
              {checking ? gt`Checking…` : gt`Try again`}
            </Button>
          </span>
        ) : null
      }
      control={
        <>
          {changes.remove ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt`Remove ${{ name: source }}`}
              {...waitWhile(busy, remove)}
            >
              <T>Remove</T>
            </Button>
          ) : null}
          <Switch
            checked={registry.enabled}
            disabled={disabled || !changes.toggle}
            readOnly={busy}
            aria-label={gt`Use ${{ source }}`}
            onCheckedChange={(enabled) =>
              void actions.run({ action: "setRegistryEnabled", id, enabled })
            }
          />
        </>
      }
    />
  );
}
