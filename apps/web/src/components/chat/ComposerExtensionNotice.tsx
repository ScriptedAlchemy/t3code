import type { UiUnavailableReason } from "@t3tools/plugin-api/ui-registry";
import { msg, useMessages, type Msg } from "gt-react";

import { useWithheldWebExtensions, type HostFeatureScope } from "../../federation/featureClient";
import { useUiCompositionValue } from "../../federation/uiComposition";
import { ComposerBanner } from "./ComposerBanner";

// One complete sentence per reason. The plugin id is a variable, so nothing is built from fragments.
const unavailableReasonCopy: Record<UiUnavailableReason, (plugin: string) => string | Msg> = {
  "definition-unavailable": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because its plugin release could not be loaded.`,
  "dependency-cycle": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because its services depend on each other in a cycle.`,
  "ambiguous-service": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because more than one plugin provides a service it needs.`,
  "missing-service": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because no loaded plugin provides a service it needs.`,
  "unavailable-provider": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because a plugin providing a service it needs is unavailable.`,
};

export function UnavailableExtensionsNotice({
  scope,
}: {
  readonly scope?: HostFeatureScope | null;
}) {
  return scope ? <OwnerNotice scope={scope} /> : <Notice />;
}

function OwnerNotice({ scope }: { readonly scope: HostFeatureScope }) {
  return <Notice blocked={useWithheldWebExtensions(scope)} />;
}

function Notice({ blocked }: { readonly blocked?: ReadonlySet<string> | null }) {
  const m = useMessages();
  const diagnostics = useUiCompositionValue((snapshot) => snapshot.diagnostics);
  const withheld = diagnostics.flatMap(({ pluginId, unavailable }) =>
    unavailable === undefined ? [] : [{ pluginId, unavailable }],
  );
  for (const pluginId of blocked ?? [])
    withheld.push({ pluginId, unavailable: "unavailable-provider" });
  if (withheld.length === 0) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="warning" role="status" data-testid="unavailable-extensions">
        <ul className="max-h-32 space-y-1 overflow-y-auto px-2 py-1 wrap-anywhere">
          {withheld.map(({ pluginId, unavailable }, index) => (
            <li key={pluginId}>
              {index > 0 && "\n"}
              {m(unavailableReasonCopy[unavailable](pluginId))}
            </li>
          ))}
        </ul>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
