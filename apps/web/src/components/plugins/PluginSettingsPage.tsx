import { Navigate, useLocation, useRouter } from "@tanstack/react-router";
import {
  requiredScopesForServerSettingsPatch,
  type EnvironmentId,
  type ExtensionSettingValue,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type { PluginPageSettings } from "@t3tools/plugin-api/ui";
import type { RegisteredSettingsPage } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";
import { Suspense, useLayoutEffect, useRef } from "react";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { getUiComposition, useUiComposition } from "../../federation/uiComposition";
import { useClientSettings } from "../../hooks/useSettings";
import { readThreadShell, useProjects, useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import type { ScopedSettingsTarget } from "../settings/scopedSettings";
import { SettingsPageContainer } from "../settings/settingsLayout";
import { PageUnavailable, PluginPageBoundary } from "./PluginPageSurface";
import { openSiblingPage, readPluginSettingsWorld } from "./openSiblingPage";
import { pluginPageLink } from "./pluginPageNavigation";
import {
  acceptsPluginSetting,
  extensionSettingKey,
  pluginSettingsPageLink,
  pluginSettingsSearch,
  resolvePluginSetting,
  retainedPluginThread,
  useSettingsPages,
} from "./pluginPageSettings";

interface PluginSettingsPageProps {
  readonly id: string | undefined;
  /** The thread the user came from; it is carried back only while it is still live in the target. */
  readonly threadId?: ThreadId | undefined;
  /** The search hit that opened the page. Only a project target may receive it. */
  readonly resultKey?: string | undefined;
  /** The environment and project of a direct link, which names a project the Settings axes do not. */
  readonly direct?:
    | { readonly environmentId?: EnvironmentId; readonly projectId: ProjectId }
    | undefined;
}

/** Renders a registered settings page against the one environment or project the scope selects. */
export function PluginSettingsPage({ direct, ...props }: PluginSettingsPageProps) {
  return direct ? (
    <DirectProjectPage {...props} direct={direct} />
  ) : (
    <ScopedSettingsPage {...props} />
  );
}

/**
 * A direct link names its project by ID. Settings selects it by group and checkout, so the link is
 * rewritten to that selection once the host can vouch for the project. It never renders against
 * the environment alone, where a write would land on a broader target than the link named.
 */
function DirectProjectPage({
  id,
  threadId,
  resultKey,
  direct,
}: PluginSettingsPageProps & { readonly direct: NonNullable<PluginSettingsPageProps["direct"]> }) {
  const projects = useProjects();
  const mode = useClientSettings((settings) => settings.sidebarProjectGroupingMode);
  const overrides = useClientSettings((settings) => settings.sidebarProjectGroupingOverrides);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // A project without its environment names nothing, and is not read as the environment's own.
  const search = direct.environmentId
    ? pluginSettingsSearch(
        { ...direct, ...(threadId && { threadId }) },
        {
          projects,
          thread: readThreadShell,
          grouping: {
            sidebarProjectGroupingMode: mode,
            sidebarProjectGroupingOverrides: overrides,
          },
          primaryEnvironmentId,
        },
      )
    : null;
  return search && id ? (
    <Navigate {...pluginSettingsPageLink({ id }, search, resultKey)} replace />
  ) : (
    <SettingsPageContainer>
      <PageUnavailable />
    </SettingsPageContainer>
  );
}

function ScopedSettingsPage({ id, threadId, resultKey }: PluginSettingsPageProps) {
  const page = useSettingsPages().find((entry) => entry.id === id);
  const { targets } = useSettingsScope();
  const target = targets.length === 1 ? targets[0]! : null;
  if (!page)
    return (
      <SettingsPageContainer>
        <PageUnavailable />
      </SettingsPageContainer>
    );
  return (
    <SettingsPageContainer>
      {target === null && page.fields.length > 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Choose one environment or project to change these settings.</T>
        </p>
      ) : null}
      <SettingsPageBody
        key={JSON.stringify([
          page.instanceId,
          page.id,
          target?.environmentId,
          target?.projectId,
          resultKey,
        ])}
        page={page}
        target={target}
        threadId={threadId}
        resultKey={target?.projectId ? resultKey : undefined}
      />
    </SettingsPageContainer>
  );
}

function SettingsPageBody({
  page,
  target,
  threadId,
  resultKey,
}: {
  readonly page: RegisteredSettingsPage;
  readonly target: ScopedSettingsTarget | null;
  readonly threadId: ThreadId | undefined;
  readonly resultKey: string | undefined;
}) {
  const registry = useUiComposition();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retained plugin callbacks must stop writing once the page or its target is replaced.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = () =>
    mounted.current &&
    getUiComposition() === registry &&
    registry
      .getSnapshot()
      .settingsPages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId);
  const projectId = target?.projectId ?? null;
  const saved = target?.settings.extensionSettings ?? {};

  const write = async (fieldId: string, value: ExtensionSettingValue | null) => {
    const field = page.fields.find((entry) => entry.id === fieldId);
    if (
      !target ||
      !isCurrent() ||
      !field ||
      !field.scopes.includes(projectId ? "project" : "environment") ||
      (value !== null && !acceptsPluginSetting(field, value))
    )
      return false;
    const key = extensionSettingKey(page.id, fieldId, projectId);
    const canonical =
      value !== null && typeof value === "object"
        ? { provider: value.provider, reference: value.reference }
        : value;
    const patch = { extensionSettings: { [key]: canonical } };
    if (
      !requiredScopesForServerSettingsPatch(patch).every((scope) =>
        readEnvironmentScope(target.environmentId, scope),
      )
    )
      return false;
    const result = await persist({ environmentId: target.environmentId, input: { patch } });
    if (result._tag !== "Success") return false;
    const stored = result.value.extensionSettings[key];
    if (canonical === null) return stored === undefined;
    if (typeof canonical !== "object") return stored === canonical;
    return (
      typeof stored === "object" &&
      stored.provider === canonical.provider &&
      stored.reference === canonical.reference
    );
  };

  const settings: PluginPageSettings = {
    fields: page.fields,
    get: (fieldId: string) => {
      const field = page.fields.find((entry) => entry.id === fieldId);
      return field && target ? resolvePluginSetting(page.id, field, projectId, saved) : null;
    },
    set: write,
    reset: (fieldId: string) => write(fieldId, null),
  };
  const threadRef = target && threadId ? { environmentId: target.environmentId, threadId } : null;
  const shell = useQuietThreadShell(threadRef);
  const thread = target && retainedPluginThread(target, shell);
  const scope = {
    ...(target && { environmentId: target.environmentId }),
    ...(projectId && { projectId }),
  };
  const openPluginView = (qualifiedPageId: string) =>
    openSiblingPage({
      registry,
      source: { kind: "settingsPages", entry: page },
      qualifiedPageId,
      isOpen: () => mounted.current && router.latestLocation.href === href,
      currentHref: () => router.latestLocation.href,
      route: (sibling) => {
        const world = readPluginSettingsWorld();
        const current =
          target && threadRef && retainedPluginThread(target, world.thread(threadRef));
        const withThread = { ...scope, ...(current && { threadId: current }) };
        if (sibling.kind === "pages") {
          const link = pluginPageLink(sibling.entry, withThread);
          return { destination: router.buildLocation(link).href, go: () => router.navigate(link) };
        }
        // Without one target the page shows no scope, so a sibling keeps the selection as is.
        const search = target ? pluginSettingsSearch(withThread, world) : undefined;
        if (search === null) return null;
        const link = pluginSettingsPageLink(sibling.entry, search);
        return { destination: router.buildLocation(link).href, go: () => router.navigate(link) };
      },
    });
  const content = (
    <page.Component
      scope={Object.freeze({ ...scope, ...(thread && { threadId: thread }) })}
      settings={settings}
      openPluginView={openPluginView}
      {...(resultKey !== undefined && { resultKey })}
    />
  );
  return (
    <PluginPageBoundary onError={(error) => registry.reportRenderFailure(page.id, error)}>
      <Suspense>
        {target ? (
          <HostFeatureClientProvider
            scope={{
              environmentId: target.environmentId,
              projectId: target.projectId,
              threadId: null,
            }}
          >
            {content}
          </HostFeatureClientProvider>
        ) : (
          content
        )}
      </Suspense>
    </PluginPageBoundary>
  );
}
