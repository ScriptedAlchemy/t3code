import { useAtomValue } from "@effect/atom-react";
import { featureContributionGeneration } from "@t3tools/client-runtime/pluginRuntime/admission";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import type { ComposerDraftsServices } from "@t3tools/client-runtime/pluginRuntime/composerCapability";
import {
  createDraftsPageDriver,
  draftHistoryReleases,
} from "@t3tools/client-runtime/pluginRuntime/composerDrafts";
import type {
  DraftsResult,
  DraftsRewindResult,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useMemo, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { outboxHolds, whenComposerDraftVersions } from "../../state/composerDraftVersions.ts";
import { rewindCopies } from "../../state/rewindCopies.ts";
import { putBackRewindCopy } from "../thread/rewindPutBack.ts";
import { serverEnvironment } from "../../state/server.ts";
import { type DraftsChannel, PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

import type { APP_ROOT } from "./runtimeRoutes.ts";

/**
 * The app's outbox and rewind copies, for the composer capability: a drafts page asks whether the
 * outbox still holds a message, and has the app put back or discard one of its environment's
 * rewind copies. The outbox sends, and the app keeps the copies' files.
 */
const draftsServices: Omit<ComposerDraftsServices, "acting"> = {
  outboxHolds: (environmentId, id) => outboxHolds(environmentId, id),
  rewindCopies: async () => {
    await rewindCopies.refresh();
    return rewindCopies.snapshot().copies;
  },
  putBack: putBackRewindCopy,
  discard: (copy) => rewindCopies.remove(copy.commandId),
};

type DraftsDriver = ReturnType<typeof createDraftsPageDriver>;
/** Each environment's open drafts page driver, which knows the copy the user is acting on now. */
const openDrivers = new Map<string, DraftsDriver>();
const rememberDriver = (environmentId: string, driver: DraftsDriver) =>
  void openDrivers.set(environmentId, driver);
const forgetDriver = (environmentId: string, driver: DraftsDriver | null) => {
  if (driver !== null && openDrivers.get(environmentId) === driver)
    openDrivers.delete(environmentId);
};
/** The app's drafts services for an environment, acting only on the copy of the user's open action. */
const draftsServicesIn = (environmentId: string): ComposerDraftsServices => ({
  ...draftsServices,
  acting: (named) => openDrivers.get(environmentId)?.acting(named) ?? false,
});

/**
 * Each environment's selected composer.drafts plugin, running that environment's draft versions in
 * a headless page for as long as the app runs. An environment with none keeps the app's history.
 */
export function PluginDraftHistories(_props: { readonly placement: typeof APP_ROOT }) {
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  return [...presentationById.keys()].map((environmentId) => (
    <PluginDraftHistory key={environmentId} environmentId={environmentId} />
  ));
}

function PluginDraftHistory(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const selection = usePluginRuntimeSelection(environmentId);
  const admitted = draftHistoryReleases(config, environmentId, selection.contributions);
  if (admitted.length === 0) return null;
  // A changed set of releases is a new page with a new driver.
  return (
    <DraftHistoryRuntime
      key={JSON.stringify(admitted)}
      environmentId={environmentId}
      admitted={admitted}
    />
  );
}

function DraftHistoryRuntime(props: {
  readonly environmentId: EnvironmentId;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
}) {
  const m = useMessages();
  const { environmentId, admitted } = props;
  const mount = useMemo(
    () => ({ surface: "composer.drafts" as const, environmentId, admitted: [...admitted] }),
    [environmentId, admitted],
  );
  const driver = useRef<DraftsDriver | null>(null);
  const handlers = useMemo(
    () => capabilityHandlers(mount, { composer: { drafts: draftsServicesIn(environmentId) } }),
    [mount, environmentId],
  );
  const handOver = async (channel: DraftsChannel | null) => {
    const versions = await whenComposerDraftVersions();
    driver.current?.close();
    forgetDriver(environmentId, driver.current);
    driver.current = null;
    if (channel === null) {
      versions.setDriver(environmentId, null);
      return;
    }
    const next = createDraftsPageDriver({
      storage: versions.storageOf(environmentId),
      readContents: () => versions.contentsIn(environmentId),
      applyVersion: versions.applyVersion,
      send: channel.tick,
      sendRewind: channel.rewind,
      setOffered: (offered) => versions.setOffered(environmentId, offered),
      admitted,
      generationOf: (owner) =>
        featureContributionGeneration(
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
          environmentId,
          owner,
        ),
      now: () => Date.now(),
    });
    driver.current = next;
    rememberDriver(environmentId, next);
    versions.setDriver(environmentId, next);
  };
  return (
    <PluginRuntimeView
      environmentId={environmentId}
      mount={mount}
      handlers={handlers}
      label={m(msg("Plugins"))}
      headless
      onDraftsChannel={(send) => void handOver(send)}
      onDraftsResult={(result: DraftsResult) => driver.current?.receive(result)}
      onDraftsRewindResult={(result: DraftsRewindResult) => driver.current?.receiveRewind(result)}
      // A page that fails hands the versions back to the app's own history.
      onFailed={() => void handOver(null)}
    />
  );
}
