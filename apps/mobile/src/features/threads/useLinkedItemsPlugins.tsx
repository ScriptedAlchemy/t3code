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
import { useGT } from "gt-react-native";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";

const NO_HANDLERS = {
  "pullRequest.readRevisionFile": async () => ({ ok: false, code: "forbidden" }),
  "pullRequest.revealLocation": async () => ({ ok: false, code: "forbidden" }),
  "projectCode.query": async () => ({ ok: false, code: "forbidden" }),
  "feature.read": async () => ({ ok: false, code: "forbidden" }),
};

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
  const gt = useGT();
  const environmentId = EnvironmentId.make(thread?.environmentId ?? "");
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const views = usePluginRuntimeContributions(environmentId, "view").filter(
    (view) => view.view === "thread.linked-items",
  );
  const [arrangement, setArrangement] = useState<PluginRuntimeArrangement | null>(null);
  const admitted = admittedRuntimeReleases(config, environmentId).filter(({ pluginId }) =>
    views.some((view) => view.pluginId === pluginId),
  );
  if (thread === null || admitted.length === 0)
    return { strip: null, lines, arranged: false } as const;
  const data = linkedItemsViewData({
    links: lines.map((line) => line.link),
    issues: [],
    statusOf: (link) => link.snapshot,
  });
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
  };
  const arranged = arrangeLinkedItems(
    lines.map((line) => line.link),
    [],
    arrangement,
  );
  const shown = new Set(arranged.shownLinks);
  return {
    strip: (
      <PluginRuntimeView
        // A new thread or a changed set of admitted releases is a new page.
        key={JSON.stringify([thread.environmentId, thread.id, admitted])}
        environmentId={environmentId}
        mount={mount}
        handlers={NO_HANDLERS}
        label={gt`Linked items`}
        fitContent
        viewData={data}
        onArrangement={setArrangement}
      />
    ),
    lines: arranged.orderLines(lines.filter((line) => shown.has(line.link))),
    arranged: arrangement !== null,
  } as const;
}
