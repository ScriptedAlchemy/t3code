import { useNavigate } from "@tanstack/react-router";
import {
  requiredScopesForServerSettingsPatch,
  type ExtensionSettingValue,
} from "@t3tools/contracts";
import type { PluginPageSettings } from "@t3tools/plugin-api/ui";
import type { RegisteredSettingsPage } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";
import { Suspense, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { getUiComposition, useUiComposition } from "../../federation/uiComposition";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import type { ScopedSettingsTarget } from "../settings/scopedSettings";
import { SettingsPageContainer } from "../settings/settingsLayout";
import { PageUnavailable, PluginPageBoundary } from "./PluginPageSurface";
import { pluginPageLink } from "./pluginPageNavigation";
import {
  acceptsPluginSetting,
  extensionSettingKey,
  pluginSettingsPageLink,
  resolvePluginSetting,
} from "./pluginPageSettings";

export function useSettingsPages() {
  const registry = useUiComposition();
  return useSyncExternalStore(registry.subscribe, () => registry.getSnapshot().settingsPages);
}

/** Renders a registered settings page against the one environment or project the scope selects. */
export function PluginSettingsPage({ id }: { readonly id: string | undefined }) {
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
        key={JSON.stringify([page.instanceId, page.id, target?.environmentId, target?.projectId])}
        page={page}
        target={target}
      />
    </SettingsPageContainer>
  );
}

function SettingsPageBody({
  page,
  target,
}: {
  readonly page: RegisteredSettingsPage;
  readonly target: ScopedSettingsTarget | null;
}) {
  const registry = useUiComposition();
  const navigate = useNavigate();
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
  const scope = Object.freeze({
    ...(target && { environmentId: target.environmentId }),
    ...(target?.projectId && { projectId: target.projectId }),
  });
  const openPluginView = async (qualifiedPageId: string) => {
    if (!isCurrent()) return false;
    const snapshot = registry.getSnapshot();
    const sameRelease = (entry: { pluginId: string; instanceId: number }) =>
      entry.pluginId === page.pluginId && entry.instanceId === page.instanceId;
    const settingsPage = snapshot.settingsPages.find(
      (entry) => entry.id === qualifiedPageId && sameRelease(entry),
    );
    if (settingsPage) {
      await navigate(pluginSettingsPageLink(settingsPage));
      return true;
    }
    const navigationPage = snapshot.pages.find(
      (entry) => entry.id === qualifiedPageId && sameRelease(entry),
    );
    if (!navigationPage) return false;
    await navigate(pluginPageLink(navigationPage, scope));
    return true;
  };
  const content = (
    <page.Component scope={scope} settings={settings} openPluginView={openPluginView} />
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
