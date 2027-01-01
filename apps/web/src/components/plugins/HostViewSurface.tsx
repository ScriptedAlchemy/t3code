import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  UiViewPreferencesProvider,
  UiViewSurface,
  type UiViewData,
  type UiViewName,
} from "@t3tools/plugin-api/ui";
import { useLocale } from "gt-react";
import type { ReactNode } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { useUiComposition, useUiCompositionValue } from "~/federation/uiComposition";
import { useQuietThreadShellSelector } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { localViewPreferences } from "./hostViewPreferences";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

/** A thread resolves its own project; settings and other non-thread owners name it directly. */
export type HostViewOwner =
  | ScopedThreadRef
  | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId | null };

interface ViewProps<K extends UiViewName> {
  readonly surface: K;
  readonly data: UiViewData[K];
  readonly children?: ReactNode;
}

export function useRegisteredView(surface: UiViewName) {
  return useUiCompositionValue((snapshot) =>
    snapshot.views.some(
      (view) => view.surface === surface && (view.kind !== "view.replacement" || view.selected),
    ),
  );
}

export function HostViewSurface<K extends UiViewName>(
  props: ViewProps<K> & { readonly owner: HostViewOwner | null },
) {
  const registered = useRegisteredView(props.surface);
  return registered && props.owner ? <OwnedView {...props} owner={props.owner} /> : props.children;
}

function OwnedView<K extends UiViewName>(props: ViewProps<K> & { readonly owner: HostViewOwner }) {
  const { owner } = props;
  const threadRef = "threadId" in owner ? owner : null;
  const threadProjectId = useQuietThreadShellSelector(threadRef, (shell) =>
    shell && shell.deletedAt === null && shell.archivedAt === null ? shell.projectId : undefined,
  );
  const canReadThread = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthOrchestrationReadScope,
  );
  const projectId = "threadId" in owner ? threadProjectId : owner.projectId;
  if (projectId === undefined || (threadRef && !canReadThread)) return props.children;
  return (
    <ScopedHostView
      {...props}
      scope={{
        environmentId: owner.environmentId,
        projectId,
        threadId: threadRef?.threadId ?? null,
      }}
    />
  );
}

/** Used once the caller has validated the owner and any data-specific grants. */
export function ScopedHostView<K extends UiViewName>(
  props: ViewProps<K> & {
    readonly scope: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId | null;
      readonly threadId: ScopedThreadRef["threadId"] | null;
    };
    readonly contributionsOnly?: boolean | undefined;
  },
) {
  const { scope } = props;
  const registry = useUiComposition();
  const locale = useLocale();
  const config = useAtomValue(serverEnvironment.configValueAtom(scope.environmentId));
  return (
    <UiViewPreferencesProvider value={localViewPreferences}>
      <UiViewSurface
        {...props}
        locale={locale}
        registry={registry}
        allowView={(view) => workspaceRuntimeRequestGeneration(config, scope, view) !== null}
        renderView={(view, children) => (
          <HostFeatureClientProvider
            pluginId={view.pluginId}
            key={JSON.stringify([scope, workspaceRuntimeRequestGeneration(config, scope, view)])}
            scope={scope}
          >
            {children}
          </HostFeatureClientProvider>
        )}
      />
    </UiViewPreferencesProvider>
  );
}
