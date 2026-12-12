import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type { PluginPageProps, UiPlugin, UiViewProps, UiViewScope } from "@t3tools/plugin-api/ui";
import { useState } from "react";

import { threadContextOperation } from "./operation.ts";
import { webServiceViewsIdentity, webThreadLabelService } from "./webServiceMetadata.ts";

function ScopedFeatureActions({ id, scope }: { id: string; scope: UiViewScope }) {
  const client = useFeatureClient();
  const [message, setMessage] = useState("");
  const queryScope =
    scope.environmentId && scope.projectId && scope.threadId
      ? {
          environmentId: scope.environmentId,
          projectId: scope.projectId,
          threadId: scope.threadId,
        }
      : null;
  const ready =
    queryScope !== null &&
    client.availability(webServiceViewsIdentity, threadContextOperation, queryScope).available;
  const service = () =>
    client.service(webServiceViewsIdentity.pluginId, "label", webThreadLabelService, id);
  const query = (threadId?: string) =>
    queryScope === null
      ? Promise.resolve({ ok: false as const, code: "unavailable" as const })
      : client.invoke(
          webServiceViewsIdentity,
          threadContextOperation,
          {},
          {
            scope: { ...queryScope, ...(threadId && { threadId }) },
          },
        );
  const readService = async () => {
    (globalThis.__t3WebServiceViewProbes ??= {})[id] = { service, query };
    const result = await service();
    setMessage(result.ok ? `${result.value.label} (${result.value.threadId})` : result.code);
  };
  const readQuery = async () => {
    const result = await query();
    setMessage(result.ok ? result.value.threadTitle : result.code);
  };
  return (
    <div data-testid={`scoped-feature-${id}`}>
      <button type="button" data-testid={`scoped-service-${id}`} onClick={() => void readService()}>
        Read scoped service
      </button>
      <button
        type="button"
        data-testid={`scoped-query-${id}`}
        disabled={!ready}
        onClick={() => void readQuery()}
      >
        Read scoped query
      </button>
      <output data-testid={`scoped-feature-status-${id}`}>{message}</output>
    </div>
  );
}

function FeatureView({ data, scope }: UiViewProps<"timeline.actions">) {
  return <ScopedFeatureActions id={data.messageId} scope={scope} />;
}

function FeatureFile({ data, scope }: UiViewProps<"file.preview">) {
  return <ScopedFeatureActions id={data.path} scope={scope} />;
}

function FeaturePage({ scope }: PluginPageProps) {
  return <ScopedFeatureActions id="page" scope={scope} />;
}

function FeatureSettings({ scope }: PluginPageProps) {
  return <ScopedFeatureActions id="settings" scope={scope} />;
}

export const uiPlugin: UiPlugin = {
  ...webServiceViewsIdentity,
  target: "web",
  contributions: [
    {
      localId: "view",
      kind: "view.contribution",
      surface: "timeline.actions",
      Component: FeatureView,
    },
    { localId: "file", kind: "view.contribution", surface: "file.preview", Component: FeatureFile },
    { localId: "page", kind: "navigation.page", Component: FeaturePage },
    { localId: "settings", kind: "settings.page", Component: FeatureSettings },
  ],
};
