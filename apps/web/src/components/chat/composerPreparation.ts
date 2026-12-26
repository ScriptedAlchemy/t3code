import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, ComposerReleaseOwner } from "@t3tools/plugin-api/ui-registry";

import { getUiComposition } from "~/federation/uiComposition";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { workspaceRuntimeRequestGeneration } from "../plugins/workspaceRuntimeRequests";

export function composerReleaseGeneration(
  config: ServerConfig | null,
  environmentId: EnvironmentId,
  owner: ComposerReleaseOwner,
) {
  return workspaceRuntimeRequestGeneration(config, { environmentId }, owner);
}

export function validateComposerInEnvironment(
  registry: ComposerUiRegistry,
  environmentId: EnvironmentId,
  intent: ComposerIntent,
) {
  const { composerPreparers } = registry.getSnapshot();
  if (composerPreparers.length === 0) return registry.validate(intent);
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return registry.validate(
    intent,
    (owner) =>
      !composerPreparers.some((preparer) => preparer.pluginId === owner.pluginId) ||
      composerReleaseGeneration(config, environmentId, owner) !== null,
  );
}

export function captureComposerPreparation(environmentId: EnvironmentId, draftKey: string) {
  const registry = getUiComposition();
  const snapshot = registry.getSnapshot();
  if (!snapshot.composerPreparers.length) return null;

  const readConfig = () => appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const config = readConfig();
  const admitted = snapshot.composerPreparers.flatMap((owner) => {
    const generation = composerReleaseGeneration(config, environmentId, owner);
    return generation === null ? [] : [{ ...owner, generation }];
  });
  if (admitted.length === 0) return null;

  return {
    environmentId,
    draftKey,
    isCurrent() {
      const live = readConfig();
      return (
        getUiComposition() === registry &&
        registry.getSnapshot() === snapshot &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
        admitted.every(
          (owner) => composerReleaseGeneration(live, environmentId, owner) === owner.generation,
        )
      );
    },
    prepare(intent: ComposerIntent) {
      return registry.prepare(intent, (candidate) =>
        admitted.some(
          (owner) =>
            owner.pluginId === candidate.pluginId && owner.releaseId === candidate.releaseId,
        ),
      );
    },
    validate: (intent: ComposerIntent) =>
      validateComposerInEnvironment(registry, environmentId, intent),
  };
}

export type ComposerPreparation = ReturnType<typeof captureComposerPreparation>;
