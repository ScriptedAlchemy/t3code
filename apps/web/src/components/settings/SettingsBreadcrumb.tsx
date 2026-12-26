import { Link, useSearch } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { usePluginTitle } from "./pluginCatalog";
import { useSettingsScope } from "./SettingsScopeContext";
import { SETTINGS_SECTION_LABELS } from "./settingsSearch";

const SETTINGS_LABEL = msg("Settings");

const PLUGIN_PAGE_PREFIX = "/settings/plugins/";

const SETTINGS_BREADCRUMB_LABELS: Readonly<Record<string, string | Msg>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/open-source-licenses": msg("Open source licenses"),
};

function settingsBreadcrumbLabel(pathname: string): string | Msg | null {
  const normalizedPathname = pathname.replace(/\/+$/, "") || "/";
  return SETTINGS_BREADCRUMB_LABELS[normalizedPathname] ?? null;
}

export function SettingsBreadcrumb({ pathname }: { pathname: string }) {
  const gt = useGT();
  const m = useMessages();
  const sectionLabel = settingsBreadcrumbLabel(pathname);
  const pluginDetails = pathname.startsWith(PLUGIN_PAGE_PREFIX);

  return (
    <WorkspaceBreadcrumb ariaLabel={gt`Settings breadcrumb`}>
      {sectionLabel || pluginDetails ? (
        <>
          <WorkspaceBreadcrumbItem>{m(SETTINGS_LABEL)}</WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
      <WorkspaceBreadcrumbItem current={!pluginDetails} className="truncate">
        {pluginDetails ? (
          <Link
            to="/settings/plugins"
            className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {m(SETTINGS_SECTION_LABELS["/settings/plugins"])}
          </Link>
        ) : (
          m(sectionLabel ?? SETTINGS_LABEL)
        )}
      </WorkspaceBreadcrumbItem>
      {pluginDetails ? (
        <PluginBreadcrumbItem pluginId={pathname.slice(PLUGIN_PAGE_PREFIX.length)} />
      ) : null}
    </WorkspaceBreadcrumb>
  );
}

function PluginBreadcrumbItem({ pluginId }: { readonly pluginId: string }) {
  const { environment } = useSettingsScope();
  const source = useSearch({
    strict: false,
    select: (search) => (typeof search.source === "string" ? search.source : undefined),
  });
  const title = usePluginTitle(environment, pluginId, source);
  if (!title) return null;
  return (
    <>
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem current>
        <span className="truncate">{title}</span>
      </WorkspaceBreadcrumbItem>
    </>
  );
}
