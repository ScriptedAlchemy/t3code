import { useAtomValue } from "@effect/atom-react";
import { featureContributionGeneration } from "@t3tools/client-runtime/pluginRuntime/admission";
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

/** One of the environment's rewind copies, as the app has it now; a page reaches no other. */
const ownCopy = async (environmentId: string, commandId: string) => {
  await rewindCopies.refresh();
  return rewindCopies
    .snapshot()
    .copies.find((copy) => copy.commandId === commandId && copy.environmentId === environmentId);
};

/**
 * The page asks whether the outbox still holds a message, and has the app put back or discard one
 * of its environment's rewind copies. The outbox sends, and the app keeps the copies' files.
 */
const draftsHandlers = (environmentId: string) => ({
  "drafts.askDelivery": async ({ id }: { readonly id: string }) => !outboxHolds(environmentId, id),
  "drafts.rewindPutBack": async ({ commandId }: { readonly commandId: string }) => {
    const copy = await ownCopy(environmentId, commandId);
    return copy === undefined ? null : putBackRewindCopy(copy);
  },
  "drafts.rewindDiscard": async ({ commandId }: { readonly commandId: string }) => {
    if ((await ownCopy(environmentId, commandId)) !== undefined)
      await rewindCopies.remove(commandId);
    return null;
  },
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
  const handlers = useMemo(() => draftsHandlers(environmentId), [environmentId]);
  const driver = useRef<ReturnType<typeof createDraftsPageDriver> | null>(null);
  const handOver = async (channel: DraftsChannel | null) => {
    const versions = await whenComposerDraftVersions();
    driver.current?.close();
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
    versions.setDriver(environmentId, next);
  };
  return (
    <PluginRuntimeView
      environmentId={environmentId}
      mount={{ surface: "composer.drafts", environmentId, admitted: [...admitted] }}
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
