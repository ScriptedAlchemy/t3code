import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { UiCommandProvider, type UiViewProviderProps } from "@t3tools/plugin-api/ui";

import { HostFeatureClientProvider } from "../../federation/featureClient";
import { useUiCommandRuntime } from "../../federation/uiCommands";

export function HostPluginScope({ scope, children }: UiViewProviderProps) {
  const runtime = useUiCommandRuntime({
    ...(scope.environmentId && { environmentId: EnvironmentId.make(scope.environmentId) }),
    ...(scope.projectId && { projectId: ProjectId.make(scope.projectId) }),
    ...(scope.threadId && { threadId: ThreadId.make(scope.threadId) }),
  });
  return (
    <UiCommandProvider runtime={runtime}>
      <HostFeatureClientProvider scope={scope}>{children}</HostFeatureClientProvider>
    </UiCommandProvider>
  );
}
