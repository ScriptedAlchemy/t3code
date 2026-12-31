import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ToggleRow } from "./controls.tsx";
import type { usePlugins } from "./plugins.ts";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

const tail = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/**
 * apps/mobile's PluginComposerParts: a plugin's composer editors and footers, each chosen with a
 * native control that checks this connection may still change plugins when pressed.
 */
export function PluginComposerParts(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
  readonly plugins: ReturnType<typeof usePlugins>;
}) {
  const { environmentId, plugin, plugins } = props;
  const m = useMessages();
  const editors = plugin.composerEditors ?? [];
  const footers = plugin.composerFooters ?? [];
  if (!plugin.installed || (editors.length === 0 && footers.length === 0)) return null;
  const { enabled } = plugin.installed;
  const busy = plugins.pending !== null;
  const choose = (part: "editor" | "footer", id: string, selected: boolean) => {
    if (!appAtomRegistry.get(serverEnvironment.changePlugins.permissionAtom(environmentId))) return;
    void plugins.setComposerPart(plugin, part, id, selected);
  };
  return (
    <SettingsSectionViews sectionId="plugin-composer-editor" environmentId={environmentId}>
      <GroupedSection
        title={m(msg("Composer"))}
        footer={`${m(msg("Changes here start after a restart."))} ${m(msg("This app keeps its built-in message editor and footer."))}`}
      >
        {editors.map(({ id, selected }) => (
          <ToggleRow
            key={id}
            title={m(msg("Use this plugin's editor"))}
            description={
              editors.length > 1
                ? m(msg`${{ editor: tail(id) }} replaces the built-in message editor.`)
                : m(msg("Replaces the built-in message editor."))
            }
            value={selected}
            disabled={!plugins.canChange || busy || (!enabled && !selected)}
            onChange={(next) => choose("editor", id, next)}
          />
        ))}
        {footers.map(({ id, selected }) => (
          <ToggleRow
            key={id}
            title={m(msg("Use this plugin's footer"))}
            description={
              footers.length > 1
                ? m(msg`${{ footer: tail(id) }} replaces the built-in composer footer.`)
                : m(msg("Replaces the built-in composer footer."))
            }
            value={selected}
            disabled={!plugins.canChange || busy || (!enabled && !selected)}
            onChange={(next) => choose("footer", id, next)}
          />
        ))}
      </GroupedSection>
    </SettingsSectionViews>
  );
}
