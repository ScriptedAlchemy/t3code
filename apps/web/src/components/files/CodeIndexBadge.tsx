import { useAtomValue } from "@effect/atom-react";
import {
  needsCodePlugin,
  projectCodeIndexBadge,
  type ProjectCodeIndexBadge,
} from "@t3tools/client-runtime/projectCode";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { projectCode } from "~/state/projectCode";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

const VARIANT = { ok: "success", warn: "warning", muted: "secondary" } as const;

/**
 * Plain-text freshness of a checkout's code index. It shows nothing until the server answers
 * rather than guessing a state.
 */
interface IndexTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** A draft has no server thread; the project's own checkout is read instead. */
  readonly threadId?: ThreadId | undefined;
}

export function useCodeIndex(props: IndexTarget) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canQuery = useAtomValue(projectCode.freshness.permissionAtom(props.environmentId));
  const supported =
    config?.environment.capabilities.projectCode === true &&
    config.environment.capabilities.projectCodeFreshness === true &&
    canQuery;
  const freshness = useEnvironmentQuery(
    supported
      ? projectCode.freshness({
          environmentId: props.environmentId,
          input: {
            projectId: props.projectId,
            ...(props.threadId ? { threadId: props.threadId } : {}),
            query: { operation: "freshness" },
          },
        })
      : null,
    m,
  );
  if (!supported) return null;
  const data = freshness.error === null ? freshness.data : null;
  const badge =
    data === null && freshness.error === null
      ? null
      : data === null
        ? {
            label: needsCodePlugin(freshness.failure)
              ? m(msg("Not installed"))
              : m(msg("Unavailable")),
            tone: "muted" as const,
            detail: freshness.error ?? "",
          }
        : projectCodeIndexBadge(data.index, m);
  return { badge, data, refresh: freshness.refresh, pending: freshness.isPending };
}

export function CodeIndexBadge(props: IndexTarget) {
  const index = useCodeIndex(props);
  return index?.badge ? <IndexLabel badge={index.badge} /> : null;
}

export function IndexLabel({ badge }: { readonly badge: ProjectCodeIndexBadge }) {
  const m = useMessages();
  return (
    <Badge
      variant={VARIANT[badge.tone]}
      size="sm"
      title={badge.detail}
      aria-label={m(
        msg`Code index: ${{
          label: badge.label,
        }}. ${{
          detail: badge.detail,
        }}`,
      )}
    >
      {badge.label}
    </Badge>
  );
}
