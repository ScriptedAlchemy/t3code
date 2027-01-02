import { useAtomValue } from "@effect/atom-react";
import { createViewAccessAtom } from "@t3tools/client-runtime/pluginRuntime/screenViewWatch";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerUiRegistry, RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Atom from "effect/reactivity/Atom";

import { useUiComposition } from "~/federation/uiComposition";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

type PresentationOwner = Pick<RegisteredPluginPage, "pluginId" | "releaseId" | "instanceId">;

// Long enough for one surface to replace another, short enough not to pin a parked renderer.
const HANDOVER_TTL_MS = 60_000;
const noPresentation = Atom.make((): object | undefined => undefined);

const viewAccessAtom = createViewAccessAtom({
  ...environmentSession,
  configValueAtom: serverEnvironment.configValueAtom,
});

function presentationAtom(environmentId: EnvironmentId, entry: PresentationOwner) {
  const owner = viewAccessAtom(environmentId, entry);
  return Atom.make((get): object | undefined => {
    const { session, grants } = get(owner);
    return session !== null && grants !== null ? Object.freeze({}) : undefined;
  }).pipe(Atom.setIdleTTL(HANDOVER_TTL_MS));
}

const byRegistry = new WeakMap<
  ComposerUiRegistry,
  (key: string) => ReturnType<typeof presentationAtom>
>();

/** What the environment says of a release and of this client's right to it. */
export const useViewAccess = (
  release: Pick<PresentationOwner, "pluginId" | "releaseId">,
  environmentId: EnvironmentId,
) => useAtomValue(viewAccessAtom(environmentId, release));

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
