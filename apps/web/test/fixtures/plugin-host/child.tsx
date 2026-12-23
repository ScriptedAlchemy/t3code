import {
  usePluginActions,
  usePluginPresentation,
  usePluginProjectNavigation,
  usePluginScope,
} from "t3_api/ui";

import { record } from "./probe";

/** A component of a nested remote. It reaches the host through T3's own remote, not a share. */
export function ChildProbe({ plugin }: { readonly plugin: string }) {
  const scope = usePluginScope();
  record(`${plugin}:child`, {
    scope,
    navigation: usePluginProjectNavigation(),
    actions: usePluginActions(),
    presentation: usePluginPresentation(),
  });
  return (
    <p>
      {plugin} child of {scope.projectId}
    </p>
  );
}
