import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SidebarCollectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createSidebarCollectionSessions,
  type SidebarCollectionArrangement,
  type SidebarCollectionChannel,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import type { PLUGIN_RUNTIME_PLACEMENTS } from "../plugins/runtimeRoutes";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";
import { sidebarCollectionPages } from "./useSidebarCollection";

const NO_HANDLERS = {};

const tellEveryList = (
  environmentId: EnvironmentId,
  arrangement: SidebarCollectionArrangement | null,
) => {
  for (const channel of sidebarCollectionPages.channels(environmentId).values())
    channel.onArrangement(arrangement);
};

/** The shared sidebar collection pages this list hosts. They draw nothing. */
export function SidebarCollectionPages(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** Which declared sidebar collection placement this mount is. */
  readonly placement: (typeof PLUGIN_RUNTIME_PLACEMENTS)["sidebar.collection"][number];
}) {
  return props.environmentIds.map((environmentId) => (
    <SidebarCollectionPage key={environmentId} environmentId={environmentId} />
  ));
}

function SidebarCollectionPage(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const contributions = usePluginRuntimeContributions(environmentId, "sidebar.collection");
  const channels = useSyncExternalStore(sidebarCollectionPages.subscribe, () =>
    sidebarCollectionPages.snapshot(environmentId),
  );
  const admitted = admittedRuntimeReleases(config, environmentId).filter(
    ({ pluginId, releaseId }) =>
      contributions.some(
        (contribution) =>
          contribution.pluginId === pluginId && contribution.releaseId === releaseId,
      ),
  );
  const runs = admitted.length > 0;
  const report = useEffectEvent(() => tellEveryList(environmentId, null));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an environment with no page arranges nothing
  useEffect(() => {
    if (!runs) report();
  }, [runs]);
  if (!runs) return null;
  return (
    <SidebarCollectionRuntime
      // A changed set of admitted releases is a new page with new sessions.
      key={JSON.stringify(admitted)}
      environmentId={environmentId}
      admitted={admitted}
      fillsPolicyKind={config?.environment.capabilities.threadShellPolicyKind === true}
      channels={channels}
    />
  );
}

function SidebarCollectionRuntime(props: {
  readonly environmentId: EnvironmentId;
  readonly admitted: SidebarCollectionMount["admitted"];
  readonly fillsPolicyKind: boolean;
  /** Every list on this page and its threads; a new value whenever one joins, leaves or changes. */
  readonly channels: ReadonlyMap<string, SidebarCollectionChannel>;
}) {
  const { environmentId, fillsPolicyKind, channels } = props;
  // One session per list per page, so an answer from a previous page or another list never applies.
  const [sessions] = useState(createSidebarCollectionSessions);
  const inputsJson = useMemo(
    () => JSON.stringify(sessions.inputs(channels, fillsPolicyKind)),
    [sessions, channels, fillsPolicyKind],
  );
  const inputs: SidebarCollectionMount["input"][] = JSON.parse(inputsJson);
  const report = useEffectEvent(() => tellEveryList(environmentId, null));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new page arranges nothing until it answers
  useEffect(() => report(), []);
  const [first] = inputs;
  if (first === undefined) return null;
  const mount: SidebarCollectionMount = {
    surface: "sidebar.collection",
    environmentId,
    admitted: props.admitted,
    input: first,
  };
  return (
    <PluginRuntimeView
      environmentId={environmentId}
      mount={mount}
      handlers={NO_HANDLERS}
      label={props.admitted.map(({ pluginId }) => pluginId).join(", ")}
      headless
      collectionInputs={inputs}
      onCollection={(result) => {
        if (result === null) return tellEveryList(environmentId, null);
        // A late answer, or one for a list that left, leaves the last applied answer in place.
        const arrangement = sessions.accept(result);
        if (arrangement !== null)
          sidebarCollectionPages
            .channels(environmentId)
            .get(result.channel)
            ?.onArrangement(arrangement);
      }}
    />
  );
}
