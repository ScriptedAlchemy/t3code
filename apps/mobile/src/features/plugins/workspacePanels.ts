import {
  createWorkspacePanelMediaHolder,
  type WorkspacePanelMedia,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanelMedia";
import { useEffect, useState } from "react";
import { createVerifiedRevisionStore } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { fetch as expoFetch } from "expo/fetch";
import { createWorkspaceActivityReader } from "@t3tools/client-runtime/pluginRuntime/workspacePanelActivity";
import { createWorkspaceFileReader } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFiles";
import { createWorkspaceFramesBinding } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import { createWorkspacePanelStore } from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { createWorkspaceActivityAtoms } from "@t3tools/client-runtime/state/workspace-activity";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey as previewThreadKey } from "@t3tools/client-runtime/environment";
import * as SecureStore from "expo-secure-store";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  convertPastedImagesToAttachments,
  createPastedTextComposerAttachment,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { deviceEnvironment, deviceHubAccessAtom } from "../../state/device";
import { orchestrationEnvironment } from "../../state/orchestration";
import { previewStreamAccessAtom, serverBrowserTabsAtom } from "../../state/preview";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";

/** A workspace panel's activity, derived as web derives it from this client's thread details. */
export const workspaceActivityAtom = createWorkspaceActivityAtoms(environmentThreadDetails);

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

/** Each project's open, showing and recently closed panels, restored on the next launch. */
export const workspacePanelStore = createWorkspacePanelStore({
  // Secure store keys allow only letters, digits, ".", "-" and "_", which the store's key keeps.
  getItem: (key) => SecureStore.getItem(key, deviceOnly),
  setItem: (key, value) => SecureStore.setItem(key, value, deviceOnly),
});

/** Reads checkout files for a panel's viewer and sources, with the file screen's permission checks. */
export const workspaceFiles = createWorkspaceFileReader({
  connectionAtomRuntime,
  registry: appAtomRegistry,
});

/**
 * Adds a panel's captured context to a thread's composer draft as a text file, as a long paste
 * becomes one. False when the draft refused it; a failed write alerts as a paste does.
 */
export async function attachWorkspaceContext(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly maxBytes: number;
  readonly file: { readonly name: string; readonly body: string };
}): Promise<boolean> {
  const attachment = await createPastedTextComposerAttachment({
    text: input.file.body,
    name: input.file.name,
    maxBytes: input.maxBytes,
  });
  const rejected = appendComposerDraftAttachments(
    scopedThreadKey(input.environmentId, ThreadId.make(input.threadId)),
    [attachment],
    { appendReference: true },
  );
  if (rejected > 0) await removePersistedComposerAttachmentFile(attachment.fileUri);
  return rejected === 0;
}

/** Reviewed revisions a panel opened, verified by the host, for the read-only revision screen. */
export const verifiedRevisions = createVerifiedRevisionStore();

/**
 * Adds a panel's screen capture to a thread's composer draft as an image, through the same import
 * a pasted image takes: it is typed, resized and kept as the draft's own file.
 */
export async function attachWorkspaceImage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}): Promise<boolean> {
  const { Directory, File, Paths } = await import("expo-file-system");
  // A file in the paste directory is the import's own, so it removes it when it is done.
  const directory = new Directory(Paths.cache, "t3-composer-paste");
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, input.name);
  file.write(input.bytes);
  const key = scopedThreadKey(input.environmentId, ThreadId.make(input.threadId));
  const result = await convertPastedImagesToAttachments({
    uris: [file.uri],
    existingCount: getComposerDraftSnapshot(key).attachments.length,
  });
  if (result.attachments.length === 0) return false;
  const rejected = appendComposerDraftAttachments(key, result.attachments, {
    appendReference: true,
  });
  return rejected === 0;
}

/**
 * This panel mount's relayed frames and image transfers. Another mount identity (another panel,
 * release or grant) disposes the previous media, so its references and transfers turn stale.
 */
export function useWorkspacePanelMedia(identity: string | null): WorkspacePanelMedia {
  const [holder] = useState(createWorkspacePanelMediaHolder);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the screen ends what the last mount held
  useEffect(() => () => holder.dispose(), [holder]);
  return holder.for(identity);
}

/** Reads a recorded change or a command's output for a panel's viewer, as the timeline reads it. */
export const readWorkspaceActivity = createWorkspaceActivityReader({
  registry: appAtomRegistry,
  turnItem: orchestrationEnvironment.turnItem,
});

/** Relays a panel's preview and device frames from streams this client opens with its own access. */
export const workspaceFrames = createWorkspaceFramesBinding({
  registry: appAtomRegistry,
  previewAccess: (environmentId) => previewStreamAccessAtom(EnvironmentId.make(environmentId)),
  deviceAccess: (environmentId, viewer) =>
    deviceHubAccessAtom([EnvironmentId.make(environmentId), viewer]),
  fetch: expoFetch as never,
  session: (environmentId) =>
    environmentSession.sessionStateAtom(EnvironmentId.make(environmentId)),
  config: (environmentId) => serverEnvironment.configValueAtom(EnvironmentId.make(environmentId)),
  previewTabs: (environmentId, threadId) =>
    serverBrowserTabsAtom(previewThreadKey({ environmentId, threadId } as never)),
  deviceState: (environmentId) =>
    deviceEnvironment.state({ environmentId: EnvironmentId.make(environmentId), input: {} }),
});
