import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import {
  arrangeLinkedItems,
  linkedItemsViewData,
} from "@t3tools/client-runtime/pluginRuntime/linkedItems";
import type {
  PluginRuntimeArrangement,
  ViewMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { PullRequestListLine } from "@t3tools/client-runtime/thread-pull-requests";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isPluginRuntimeKind } from "@t3tools/client-runtime/pluginRuntime/contributions";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import { useViewPreferences } from "../plugins/viewPreferences.ts";

/**
 * Plugin views around a thread's linked pull requests, such as Linked Items' search, sort and
 * filters. Returns the plugins' strip and the rows as they ask to show them.
 */
export function useLinkedItemsPlugins(
  thread: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly id: string;
  } | null,
  lines: ReadonlyArray<PullRequestListLine>,
) {
  const m = useMessages();
  const environmentId = thread?.environmentId
    ? EnvironmentId.make(thread?.environmentId)
    : NO_ENVIRONMENT_ID;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const views = usePluginRuntimeContributions(environmentId, "view").filter((view) =>
    isPluginRuntimeKind(
      view,
      "view.contribution:thread.linked-items",
      "view.decorator:thread.linked-items",
      "view.replacement:thread.linked-items",
    ),
  );
  const [arrangement, setArrangement] = useState<PluginRuntimeArrangement | null>(null);
  const admitted = admittedRuntimeReleases(config, environmentId).filter(({ pluginId }) =>
    views.some((view) => view.pluginId === pluginId),
  );
  const bridge = useFeatureBridge(
    thread === null
      ? null
      : { environmentId: thread.environmentId, projectId: thread.projectId, threadId: thread.id },
    admitted,
  );
  const preferences = useViewPreferences(thread?.environmentId ?? null, admitted);
  if (thread === null || admitted.length === 0) return { strip: null, lines } as const;
  const links = lines.map((line) => line.link);
  const data = linkedItemsViewData({ links, issues: [], statusOf: (link) => link.snapshot });
  const mount: ViewMount = {
    surface: "view",
    view: "thread.linked-items",
    scope: {
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      threadId: thread.id,
    },
    data,
    admitted,
    ...(bridge.context ? { feature: bridge.context } : {}),
    preferences: preferences.snapshot,
  };
  const arranged = arrangeLinkedItems(links, [], arrangement);
  const shown = new Set(arranged.shownLinks);
  return {
    strip: (
      <PluginRuntimeView
        // A new thread, admitted release or grant is a new page.
        key={JSON.stringify([thread.environmentId, thread.id, admitted, bridge.context])}
        environmentId={environmentId}
        mount={mount}
        handlers={{ ...bridge.handlers, ...capabilityHandlers(mount, preferences.services) }}
        viewPreferences={preferences.snapshot}
        label={m(msg("Linked items"))}
        fitContent
        viewData={data}
        onArrangement={setArrangement}
      />
    ),
    lines: arranged.orderLines(lines.filter((line) => shown.has(line.link))),
  } as const;
}
