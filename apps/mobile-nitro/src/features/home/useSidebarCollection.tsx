import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SidebarCollectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createSidebarCollectionSession,
  mergeSidebarCollections,
  type SidebarCollectionArrangement,
  sidebarCollectionThreads,
} from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import type { ThreadListCollection } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ReactNode, useEffect, useEffectEvent, useMemo, useState } from "react";

import { serverEnvironment } from "../../state/server.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";

const NO_HANDLERS = {};

type Arrangements = ReadonlyMap<EnvironmentId, SidebarCollectionArrangement | null>;

/**
 * Runs each environment's sidebar collection policies over its loaded threads, as the web sidebar
 * runs them, and returns what they ask of the list. Render `pages`; they draw nothing. Until a
 * page answers, or once it fails, its environment's rows keep the host's order and all show.
 */
export function useSidebarCollection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The routed thread and the row it is listed under; no policy hides them. */
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
}): { readonly collection: ThreadListCollection | null; readonly pages: ReactNode } {
  const [arrangements, setArrangements] = useState<Arrangements>(() => new Map());
  // An environment that left the list no longer arranges it.
  const collection = mergeSidebarCollections(
    input.environmentIds.map((environmentId) => arrangements.get(environmentId) ?? null),
  );
  return {
    collection,
    pages: input.environmentIds.map((environmentId) => (
      <SidebarCollectionPage
        key={environmentId}
        environmentId={environmentId}
        threads={input.threads}
        protectedKeys={input.protectedKeys}
        hasUnloadedSettledThreads={input.hasUnloadedSettledThreads}
        onArrangement={(arrangement) =>
          setArrangements((previous) =>
            previous.get(environmentId) === arrangement
              ? previous
              : new Map(previous).set(environmentId, arrangement),
          )
        }
      />
    )),
  };
}

function SidebarCollectionPage(props: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
  readonly onArrangement: (arrangement: SidebarCollectionArrangement | null) => void;
}) {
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
  // An environment with no page arranges nothing.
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
  // A new page arranges nothing until it answers.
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
