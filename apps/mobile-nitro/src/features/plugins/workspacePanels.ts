import {
  createWorkspacePanelMediaHolder,
  type WorkspacePanelMedia,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanelMedia";
import { useEffect, useState } from "react";
import { createVerifiedRevisionStore } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { createWorkspaceActivityReader } from "@t3tools/client-runtime/pluginRuntime/workspacePanelActivity";
import { createWorkspaceFileReader } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFiles";
import { createWorkspaceFramesBinding } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import { createWorkspacePanelStore } from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { createWorkspaceActivityAtoms } from "@t3tools/client-runtime/state/workspace-activity";
import { scopedThreadKey as previewThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { t3Platform } from "../../platform/native.ts";
import { addPastedImages, readDraftAttachments } from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { deviceEnvironment, deviceHubAccessAtom } from "../../state/device.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { previewStreamAccessAtom, serverBrowserTabsAtom } from "../../state/preview.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";

/** A workspace panel's activity, derived as web derives it from this client's thread details. */
export const workspaceActivityAtom = createWorkspaceActivityAtoms(environmentThreadDetails);

/**
 * Each project's open, showing and recently closed panels, in a file beside the preferences so the
 * next launch restores them. Clearing client storage leaves it alone, as it does the preferences.
 */
export const workspacePanelStore = createWorkspacePanelStore({
  getItem: (key) => t3Platform().readCacheFileSync(`${key}.json`) ?? null,
  setItem: (key, value) => void t3Platform().writeCacheFile(`${key}.json`, value),
});

/** Reads checkout files for a panel's viewer and sources, with the file screen's permission checks. */
export const workspaceFiles = createWorkspaceFileReader({
  connectionAtomRuntime,
  registry: appAtomRegistry,
});

/** Reviewed revisions a panel opened, verified by the host, for the read-only revision screen. */
export const verifiedRevisions = createVerifiedRevisionStore();

const CAPTURES = "workspace-captures";

/**
 * Adds a panel's screen capture to a thread's composer draft as an image, through the same import
 * a pasted image takes. True once the draft holds it; a refused image alerts as a paste does.
 */
export async function attachWorkspaceImage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}): Promise<boolean> {
  const platform = t3Platform();
  const path = `${CAPTURES}/${input.name}`;
  // The thread composer's draft key, as Composer.tsx keys it.
  const key = `${input.environmentId}:${input.threadId}`;
  try {
    await platform.writeCacheFileBytes(path, input.bytes.slice().buffer);
    const url = await platform.copyCacheFile(path, `${CAPTURES}/import-${input.name}`);
    const before = readDraftAttachments(key).length;
    await addPastedImages({
      key,
      environmentId: input.environmentId,
      existingCount: 0,
      fileURLs: [url],
      providerFailed: false,
      onFailure: () => undefined,
    });
    return readDraftAttachments(key).length > before;
  } catch {
    return false;
  } finally {
    void platform.removeCacheFiles(CAPTURES).catch(() => undefined);
  }
}

/**
 * This panel mount's relayed frames and image transfers. Another mount identity (another panel,
 * release or grant) disposes the previous media, so its references and transfers turn stale.
 */
export function useWorkspacePanelMedia(identity: string | null): WorkspacePanelMedia {
  const [holder] = useState(createWorkspacePanelMediaHolder);
  // Leaving the screen ends what the last mount held.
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
  fetch: globalThis.fetch as never,
  session: (environmentId) =>
    environmentSession.sessionStateAtom(EnvironmentId.make(environmentId)),
  config: (environmentId) => serverEnvironment.configValueAtom(EnvironmentId.make(environmentId)),
  previewTabs: (environmentId, threadId) =>
    serverBrowserTabsAtom(previewThreadKey({ environmentId, threadId } as never)),
  deviceState: (environmentId) =>
    deviceEnvironment.state({ environmentId: EnvironmentId.make(environmentId), input: {} }),
});
