import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { sessionDeniesScope } from "../state/session.ts";
import type { EnvironmentThreadState } from "../state/threadState.ts";
import { featureContributionGeneration, featureReleaseStatus } from "./admission.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import {
  projectNavigationDestinations,
  type ProjectNavigationProject,
} from "./projectNavigation.ts";
import {
  projectListEvents,
  sameAccess,
  threadIsGone,
  type ViewAccess,
  type ViewEvent,
} from "./screenViewRules.ts";

// What web and both phones watch on behalf of a live view: its access, its thread and its projects.

/** A plugin release's access to an environment. It changes only when a part of it does. */
export function createViewAccessAtom(sources: {
  readonly transportSessionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<Option.Option<object>, unknown>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const accessOf = Atom.family((key: string) => {
    const [environmentId, pluginId, releaseId] = JSON.parse(key) as [EnvironmentId, string, string];
    const release = { pluginId, releaseId };
    return Atom.make((get): ViewAccess => {
      const session = AsyncResult.getOrElse(get(sources.transportSessionAtom(environmentId)), () =>
        Option.none(),
      );
      const auth = get(sources.sessionStateAtom(environmentId));
      const denied = sessionDeniesScope(auth, AuthOrchestrationReadScope);
      // A check that failed on the network took nothing away, so the last answer stands.
      const granted =
        auth._tag === "Failure" && denied ? null : Option.getOrNull(AsyncResult.value(auth));
      const config = get(sources.configValueAtom(environmentId));
      return {
        session: Option.getOrNull(session),
        grants: granted?.authenticated
          ? JSON.stringify([granted.sessionId, granted.scopes, granted.permissions])
          : null,
        denied,
        release: featureReleaseStatus(config, environmentId, release),
        generation: featureContributionGeneration(config, environmentId, release),
      };
    }).pipe(
      Atom.withEquality(sameAccess),
      // Eager, so a revalidation while no surface is mounted cannot end a handover between two.
      Atom.setLazy(false),
    );
  });
  return (
    environmentId: EnvironmentId,
    { pluginId, releaseId }: { readonly pluginId: string; readonly releaseId: string },
  ): Atom.Atom<ViewAccess> => accessOf(JSON.stringify([environmentId, pluginId, releaseId]));
}

/** Whether the thread in hand is gone, from the details every client keeps of it. */
export const threadHasLeft = (state: EnvironmentThreadState): boolean =>
  threadIsGone(state.status === "deleted", Option.getOrNull(state.data)?.thread ?? null);

/** Sends a view what each change of an environment's project list means to it. */
export function watchProjectList(input: {
  readonly environmentId: EnvironmentId;
  readonly readProjects: () => ReadonlyArray<ProjectNavigationProject>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly send: (event: ViewEvent) => void;
}): () => void {
  const { environmentId, readProjects } = input;
  let known = projectNavigationDestinations(environmentId, readProjects());
  return input.subscribe(() => {
    const before = known;
    known = projectNavigationDestinations(environmentId, readProjects(), before.incarnations);
    for (const event of projectListEvents(environmentId, before.destinations, known.destinations))
      input.send(event);
  });
}

/**
 * A view's handlers, which run and answer only under the access they were made with. A client
 * learns of other access before it has told the page, and an answer may arrive in between.
 */
export function underAccess(
  handlers: PluginRuntimeHandlers,
  isCurrent: () => boolean,
): PluginRuntimeHandlers {
  const cancelled = { ok: false, code: "cancelled" } as const;
  type Handler = (params: unknown, signal: AbortSignal, feed: Feed) => Promise<unknown>;
  type Feed = (update: unknown) => Promise<void>;
  return Object.fromEntries(
    Object.entries(handlers as Record<string, Handler>).map(([method, handle]) => [
      method,
      async (params: unknown, signal: AbortSignal, feed: Feed) => {
        if (!isCurrent()) return cancelled;
        const result = await handle(params, signal, async (update) => {
          if (isCurrent()) await feed(update);
        });
        return isCurrent() ? result : cancelled;
      },
    ]),
  ) as PluginRuntimeHandlers;
}
