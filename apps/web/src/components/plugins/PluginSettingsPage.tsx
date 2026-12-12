import type { PluginPageProps, PluginPageSettings } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import type { ExtensionSettingValue } from "@t3tools/contracts";
import { requiredScopesForServerSettingsPatch } from "@t3tools/contracts";
import { useLocation, useRouter } from "@tanstack/react-router";
import { getUiComposition } from "../../federation/uiComposition";
import { readProject, useProject } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { HostPluginScope } from "./HostPluginScope";
import {
  acceptsPluginSetting,
  extensionSettingKey,
  resolvePluginSetting,
} from "./pluginPageSettings";

export function PluginSettingsPage({
  page,
  scope,
  resultKey,
  openPluginView,
}: PluginPageProps & { page: RegisteredPluginPage }) {
  const context = useSettingsScope();
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const target =
    context.scope.kind === "unavailable" || context.targets.length !== 1
      ? null
      : context.targets[0];
  const projectId = scope.projectId ?? target?.projectId ?? null;
  const projectRef =
    target && projectId ? { environmentId: target.environmentId, projectId } : null;
  const project = useProject(projectRef);
  const validTarget =
    target &&
    (!projectId || project !== null) &&
    (!scope.environmentId || target.environmentId === scope.environmentId) &&
    (!scope.projectId || !target.projectId || scope.projectId === target.projectId)
      ? target
      : null;
  const write = async (id: string, value: ExtensionSettingValue | null): Promise<boolean> => {
    const active = getUiComposition()
      .getSnapshot()
      .pages.find((entry) => entry.id === page.id && entry.instanceId === page.instanceId);
    const field = active?.fields.find((entry) => entry.id === id);
    if (
      !validTarget ||
      (projectRef && readProject(projectRef) === null) ||
      router.latestLocation.href !== href ||
      !field ||
      !field.scopes.includes(projectId ? "project" : "environment") ||
      (value !== null && !acceptsPluginSetting(field, value))
    )
      return false;
    const key = extensionSettingKey(page.id, id, projectId);
    const canonical =
      value && typeof value === "object"
        ? { provider: value.provider, reference: value.reference }
        : value;
    const patch = { extensionSettings: { [key]: canonical } };
    if (
      !requiredScopesForServerSettingsPatch(patch).every((scope) =>
        readEnvironmentScope(validTarget.environmentId, scope),
      )
    )
      return false;
    const result = await persist({ environmentId: validTarget.environmentId, input: { patch } });
    if (result._tag !== "Success") return false;
    const stored = result.value.extensionSettings?.[key];
    return canonical === null
      ? stored === undefined
      : typeof canonical === "object"
        ? !!stored &&
          typeof stored === "object" &&
          stored.provider === canonical.provider &&
          stored.reference === canonical.reference
        : canonical === stored;
  };
  const settings: PluginPageSettings = {
    fields: page.fields,
    get: (id) => {
      const field = page.fields.find((entry) => entry.id === id);
      return field && validTarget
        ? resolvePluginSetting(
            page.id,
            field,
            projectId,
            validTarget.settings.extensionSettings ?? {},
          )
        : null;
    },
    set: write,
    reset: (id) => write(id, null),
  };
  const clientScope =
    validTarget && !context.deviceOnly
      ? {
          environmentId: validTarget.environmentId,
          ...(projectId && { projectId }),
          ...(scope.threadId && { threadId: scope.threadId }),
        }
      : {};
  return (
    <HostPluginScope scope={clientScope}>
      <page.Component
        scope={scope}
        openPluginView={openPluginView}
        settings={settings}
        {...(resultKey && { resultKey })}
      />
    </HostPluginScope>
  );
}
