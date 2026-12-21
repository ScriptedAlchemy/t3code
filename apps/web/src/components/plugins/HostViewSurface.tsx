import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import {
  UiViewSurface,
  type UiViewData,
  type UiViewIdentity,
  type UiViewName,
} from "@t3tools/plugin-api/ui";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { useUiComposition, useUiCompositionValue } from "~/federation/uiComposition";
import { useQuietThreadShellSelector } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

/** A thread resolves its own project; settings and other non-thread owners name it directly. */
export type HostViewOwner =
  | ScopedThreadRef
  | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId | null };

/**
 * Renders the plugin views registered for `surface` whose release is the one this environment
 * currently runs, each with the owner's feature client. Renders nothing for a surface without one.
 */
export function HostViewSurface<K extends UiViewName>(props: {
  readonly surface: K;
  readonly owner: HostViewOwner | null;
  readonly data: UiViewData[K];
}) {
  const { surface, owner } = props;
  const registered = useUiCompositionValue((snapshot) =>
    snapshot.views.some((view) => view.surface === surface),
  );
  return registered && owner ? (
    <AdmittedViews surface={surface} owner={owner} data={props.data} />
  ) : null;
}

function AdmittedViews<K extends UiViewName>(props: {
  readonly surface: K;
  readonly owner: HostViewOwner;
  readonly data: UiViewData[K];
}) {
  const { surface, owner } = props;
  const registry = useUiComposition();
  const views = useUiCompositionValue((snapshot) => snapshot.views);
  const { environmentId } = owner;
  const threadRef = "threadId" in owner ? owner : null;
  const threadProjectId = useQuietThreadShellSelector(threadRef, (shell) => shell?.projectId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projectId = "threadId" in owner ? threadProjectId : owner.projectId;
  // A thread view waits for its shell: an unknown owner must not bind project services.
  if (projectId === undefined) return null;
  const allowView = (view: UiViewIdentity) =>
    workspaceRuntimeRequestGeneration(config, { environmentId }, view) !== null;
  if (!views.some((view) => view.surface === surface && allowView(view))) return null;
  const scope = { environmentId, projectId, threadId: threadRef?.threadId ?? null };
  return (
    <HostFeatureClientProvider key={JSON.stringify(scope)} scope={scope}>
      <UiViewSurface
        registry={registry}
        allowView={allowView}
        surface={surface}
        scope={scope}
        data={props.data}
      />
    </HostFeatureClientProvider>
  );
}
