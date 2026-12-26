import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerUiRegistry, RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import { useUiComposition } from "~/federation/uiComposition";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

type PresentationOwner = Pick<RegisteredPluginPage, "pluginId" | "releaseId" | "instanceId">;

// Long enough for one surface to replace another, short enough not to pin a parked renderer.
const HANDOVER_TTL_MS = 60_000;
const noPresentation = Atom.make((): object | undefined => undefined);

function presentationAtom(environmentId: EnvironmentId, entry: PresentationOwner) {
  const owner = Atom.make((get) => {
    const session = Option.getOrNull(
      AsyncResult.getOrElse(get(environmentSession.transportSessionAtom(environmentId)), () =>
        Option.none(),
      ),
    );
    const access = get(environmentSession.sessionStateAtom(environmentId));
    const auth = access._tag === "Success" && access.value.authenticated ? access.value : null;
    const grants = auth && JSON.stringify([auth.sessionId, auth.scopes, auth.permissions]);
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return [
      session,
      grants,
      workspaceRuntimeRequestGeneration(config, { environmentId }, entry),
    ] as const;
  }).pipe(
    Atom.withEquality(shallow),
    // Eager, so a revalidation while no surface is mounted cannot end the handover.
    Atom.setLazy(false),
  );
  return Atom.make((get): object | undefined => {
    const [session, grants] = get(owner);
    return session && grants !== null ? Object.freeze({}) : undefined;
  }).pipe(Atom.setIdleTTL(HANDOVER_TTL_MS));
}

const byRegistry = new WeakMap<
  ComposerUiRegistry,
  (key: string) => ReturnType<typeof presentationAtom>
>();

/**
 * One identity per plugin registration and environment, shared by every surface that calls this.
 * Any session, permission or release change replaces it, including one between two mounts.
 */
export function usePluginPresentation(
  entry: PresentationOwner | undefined,
  environmentId: string | undefined,
): object | undefined {
  const registry = useUiComposition();
  let presentations = byRegistry.get(registry);
  if (!presentations) {
    presentations = Atom.family((key: string) => {
      const [environment, owner] = JSON.parse(key) as [string, PresentationOwner];
      return presentationAtom(EnvironmentId.make(environment), owner);
    });
    byRegistry.set(registry, presentations);
  }
  const { pluginId, releaseId, instanceId } = entry ?? {};
  return useAtomValue(
    entry && environmentId
      ? presentations(JSON.stringify([environmentId, { pluginId, releaseId, instanceId }]))
      : noPresentation,
  );
}
