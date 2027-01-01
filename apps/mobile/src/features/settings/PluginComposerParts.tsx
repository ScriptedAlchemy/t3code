import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { usePlugins } from "./plugins";

const tail = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/**
 * The composer editors and footers a plugin offers, to use one in place of the built-in one, as
 * web's plugin page lists them. Choosing one stays a native control, and checks this connection may
 * still change plugins when pressed. This app keeps its own editor; the choice applies elsewhere.
 */
export function PluginComposerParts(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
  readonly plugins: ReturnType<typeof usePlugins>;
}) {
  const { environmentId, plugin, plugins } = props;
  const gt = useGT();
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
      <SettingsSection
        title={gt`Composer`}
        footer={`${gt`Changes here start after a restart.`} ${gt`This app keeps its built-in message editor and footer.`}`}
      >
        {editors.map(({ id, selected }) => (
          <SettingsSwitchRow
            key={id}
            label={gt`Use this plugin's editor`}
            subtitle={
              editors.length > 1
                ? gt`${{ editor: tail(id) }} replaces the built-in message editor.`
                : gt`Replaces the built-in message editor.`
            }
            value={selected}
            disabled={!plugins.canChange || busy || (!enabled && !selected)}
            onValueChange={(next) => choose("editor", id, next)}
          />
        ))}
        {footers.map(({ id, selected }) => (
          <SettingsSwitchRow
            key={id}
            label={gt`Use this plugin's footer`}
            subtitle={
              footers.length > 1
                ? gt`${{ footer: tail(id) }} replaces the built-in composer footer.`
                : gt`Replaces the built-in composer footer.`
            }
            value={selected}
            disabled={!plugins.canChange || busy || (!enabled && !selected)}
            onValueChange={(next) => choose("footer", id, next)}
          />
        ))}
      </SettingsSection>
    </SettingsSectionViews>
  );
}
