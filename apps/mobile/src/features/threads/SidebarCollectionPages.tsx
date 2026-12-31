import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SidebarCollectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createSidebarCollectionSession,
  type SidebarCollectionArrangement,
  sidebarCollectionThreads,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useMemo, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";
import type { SidebarCollectionPageInput } from "./useSidebarCollection";

const NO_HANDLERS = {};

/** The sidebar collection pages `useSidebarCollection` asks for. They draw nothing. */
export function SidebarCollectionPages(props: {
  readonly pages: ReadonlyArray<SidebarCollectionPageInput>;
}) {
  return props.pages.map((page) => <SidebarCollectionPage key={page.environmentId} {...page} />);
}

function SidebarCollectionPage(props: SidebarCollectionPageInput) {
  const { environmentId } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const contributions = usePluginRuntimeContributions(environmentId, "sidebar.collection");
  const admitted = admittedRuntimeReleases(config, environmentId).filter(
    ({ pluginId, releaseId }) =>
      contributions.some(
        (contribution) =>
          contribution.pluginId === pluginId && contribution.releaseId === releaseId,
      ),
  );
  const threads = sidebarCollectionThreads({
    environmentId,
    threads: props.threads,
    fillsPolicyKind: config?.environment.capabilities.threadShellPolicyKind === true,
    protectedKeys: props.protectedKeys,
    hasUnloadedSettledThreads: props.hasUnloadedSettledThreads,
  });
  const runs = admitted.length > 0 && threads.threads.length > 0;
  const report = useEffectEvent(props.onArrangement);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an environment with no page arranges nothing
  useEffect(() => {
    if (!runs) report(null);
  }, [runs]);
  if (!runs) return null;
  return (
    <SidebarCollectionRuntime
      // A changed set of admitted releases is a new page with a new session.
      key={JSON.stringify(admitted)}
      environmentId={environmentId}
      admitted={admitted}
      threadsJson={JSON.stringify(threads)}
      onArrangement={props.onArrangement}
    />
  );
}

function SidebarCollectionRuntime(props: {
  readonly environmentId: EnvironmentId;
  readonly admitted: SidebarCollectionMount["admitted"];
  readonly threadsJson: string;
  readonly onArrangement: (arrangement: SidebarCollectionArrangement | null) => void;
}) {
  // One session per page, so an answer from a previous page is never applied.
  const [session] = useState(createSidebarCollectionSession);
  const { threadsJson } = props;
  const collectionInput = useMemo(
    () => session.next(JSON.parse(threadsJson)),
    [session, threadsJson],
  );
  const report = useEffectEvent(props.onArrangement);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new page arranges nothing until it answers
  useEffect(() => report(null), []);
  const mount: SidebarCollectionMount = {
    surface: "sidebar.collection",
    environmentId: props.environmentId,
    admitted: props.admitted,
    input: collectionInput,
  };
  return (
    <PluginRuntimeView
      environmentId={props.environmentId}
      mount={mount}
      handlers={NO_HANDLERS}
      label={props.admitted.map(({ pluginId }) => pluginId).join(", ")}
      headless
      collectionInput={collectionInput}
      onCollection={(result) => {
        if (result === null) return props.onArrangement(null);
        // A late answer for an older revision leaves the last applied answer in place.
        const arrangement = session.accept(result);
        if (arrangement !== null) props.onArrangement(arrangement);
      }}
    />
  );
}
