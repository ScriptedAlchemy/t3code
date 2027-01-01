import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SidebarCollectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createSidebarCollectionPages,
  createSidebarCollectionSessions,
  mergeSidebarCollections,
  type SidebarCollectionArrangement,
  type SidebarCollectionChannel,
  sidebarCollectionThreads,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListCollection } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { serverEnvironment } from "../../state/server.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";

/**
 * Every thread list in the app shares one sidebar collection page per environment, as the home
 * list and the sidebar do in an expanded layout. Each list keeps its own channel on it.
 */
const sidebarCollectionPages = createSidebarCollectionPages();

type Arrangements = ReadonlyMap<EnvironmentId, SidebarCollectionArrangement | null>;

/**
 * Runs each environment's sidebar collection policies over this list's loaded threads, as the web
 * sidebar runs them, and returns what they ask of the list. Render `pages`: the shared pages this
 * list hosts, which draw nothing. Until a page answers this list, or once it fails, that
 * environment's rows keep the host's order and all show.
 */
export function useSidebarCollection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The routed thread and the row it is listed under; no policy hides them. */
  readonly protectedKeys: ReadonlyArray<string>;
  /** Each environment's unloaded settled threads; an environment with none is absent. */
  readonly unloadedSettledCounts: ReadonlyMap<EnvironmentId, number>;
}): {
  readonly collection: ThreadListCollection | null;
  readonly pages: ReactNode;
} {
  const listId = useId();
  const [arrangements, setArrangements] = useState<Arrangements>(() => new Map());
  const channelsJson = JSON.stringify(
    input.environmentIds.map((environmentId) => [
      environmentId,
      JSON.stringify(
        sidebarCollectionThreads({
          environmentId,
          threads: input.threads,
          protectedKeys: input.protectedKeys,
          hasUnloadedSettledThreads: input.unloadedSettledCounts.has(environmentId),
        }),
      ),
    ]),
  );
  const published = useRef<ReadonlySet<EnvironmentId>>(new Set());
  // Publishes this list's threads to each environment's shared page.
  useEffect(() => {
    const channels: ReadonlyArray<readonly [EnvironmentId, string]> = JSON.parse(channelsJson);
    const next = new Set(channels.map(([environmentId]) => environmentId));
    for (const [environmentId, threadsJson] of channels)
      sidebarCollectionPages.set(environmentId, listId, {
        threadsJson,
        onArrangement: (arrangement) =>
          setArrangements((previous) =>
            previous.get(environmentId) === arrangement
              ? previous
              : new Map(previous).set(environmentId, arrangement),
          ),
      });
    const left = [...published.current].filter((environmentId) => !next.has(environmentId));
    for (const environmentId of left) sidebarCollectionPages.remove(environmentId, listId);
    // An environment this list left keeps no answer, so rejoining starts from the host's order.
    if (left.length > 0)
      setArrangements((previous) => {
        const kept = new Map(previous);
        for (const environmentId of left) kept.delete(environmentId);
        return kept;
      });
    published.current = next;
  }, [channelsJson, listId]);
  // A list that leaves stops sharing every page.
  useEffect(
    () => () => {
      for (const environmentId of published.current)
        sidebarCollectionPages.remove(environmentId, listId);
      published.current = new Set();
    },
    [listId],
  );
  const owned = useSyncExternalStore(sidebarCollectionPages.subscribe, () =>
    sidebarCollectionPages.ownedBy(listId).join("\n"),
  );
  return {
    // An environment that left the list no longer arranges it.
    collection: mergeSidebarCollections(
      input.environmentIds.map((environmentId) => ({
        arrangement: arrangements.get(environmentId) ?? null,
        hasUnloadedSettledThreads: input.unloadedSettledCounts.has(environmentId),
      })),
    ),
    pages: (
      <SidebarCollectionPages
        environmentIds={owned === "" ? [] : (owned.split("\n") as EnvironmentId[])}
      />
    ),
  };
}

const NO_HANDLERS = {};

const tellEveryList = (
  environmentId: EnvironmentId,
  arrangement: SidebarCollectionArrangement | null,
) => {
  for (const channel of sidebarCollectionPages.channels(environmentId).values())
    channel.onArrangement(arrangement);
};

/** The shared sidebar collection pages this list hosts. They draw nothing. */
function SidebarCollectionPages(props: { readonly environmentIds: ReadonlyArray<EnvironmentId> }) {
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
  // An environment with no page arranges nothing.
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
  // A new page arranges nothing until it answers.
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
