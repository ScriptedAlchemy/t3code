import { useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "./settingsLayout";

export interface Places {
  readonly panels: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly inComposer: boolean;
}

export const hasPlaces = ({ panels, inComposer }: Places) => panels.length > 0 || inComposer;

/**
 * Where a running plugin shows up outside Settings, for the places nothing else points to. A
 * native client opens panels from a thread's menu rather than the right panel.
 */
export function PluginPlaces(places: Places & { readonly openedFrom: "desktop" | "mobile" }) {
  const gt = useGT();
  const { panels, inComposer, openedFrom } = places;
  if (!hasPlaces(places)) return null;
  const panelHint =
    openedFrom === "desktop"
      ? gt`A panel in threads you have started. Open it with + in the right panel, or search for it in the command palette.`
      : gt`A panel in threads you have started. Open it from Workspace panels in the thread's menu.`;
  return (
    <SettingsSection id="plugin-places" title={gt`Where to find it`}>
      {panels.map((panel) => (
        <SettingsRow key={panel.id} title={panel.title} description={panelHint} />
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
