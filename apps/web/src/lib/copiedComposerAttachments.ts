import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  type PluginContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { randomUUID } from "./utils";

// Keep the latest copy's files alive after source removal, including preview URL revocation.
// Replacing the copy releases the previous files instead of accumulating draft attachments.
let latestCopy: {
  environmentId: EnvironmentId;
  files: ReadonlyMap<string, File>;
  plugins: ReadonlyMap<string, PluginContextRecord>;
} | null = null;

export function rememberCopiedComposerAttachments(
  environmentId: EnvironmentId,
  files: ReadonlyMap<string, File>,
  records: readonly PluginContextRecord[] = [],
): ComposerContextRecord[] {
  // A plugin payload may contain private lookup keys. Only the label and a local reference
  // travel through the OS clipboard, including the text/html fallback.
  const plugins = new Map<string, PluginContextRecord>();
  const references = records.map(({ prepared: _preview, ...record }) => {
    const key = randomUUID();
    plugins.set(key, record);
    return {
      version: 1,
      kind: "plugin",
      contextId: record.contextId,
      label: record.label,
      payload: key,
    } as const;
  });
  latestCopy = files.size || plugins.size ? { environmentId, files, plugins } : null;
  return references;
}

// Register the latest copy when the user copies, even for a send that failed earlier.
export function copyComposerDraftFragment(
  source: ComposerContextClipboardFragment["source"],
  records: readonly ComposerContextRecord[],
  files: ReadonlyMap<string, File>,
  plugins: readonly PluginContextRecord[],
) {
  if (records.length === 0 && plugins.length === 0) return null;
  const references = rememberCopiedComposerAttachments(source.environmentId, files, plugins);
  return encodeComposerContextFragment({
    version: 1,
    source,
    // A paste refuses the whole fragment when it holds more than this.
    records: [...records, ...references].slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
  });
}

export function copiedComposerPlugin(
  environmentId: EnvironmentId,
  reference: ComposerContextRecord,
) {
  if (
    latestCopy?.environmentId !== environmentId ||
    reference.kind !== "plugin" ||
    !("payload" in reference) ||
    typeof reference.payload !== "string"
  )
    return undefined;
  const record = latestCopy.plugins.get(reference.payload);
  return record?.contextId === reference.contextId && record.label === reference.label
    ? record
    : undefined;
}

export function copiedComposerAttachmentFile(
  environmentId: EnvironmentId,
  attachmentId: string,
): File | undefined {
  return latestCopy?.environmentId === environmentId
    ? latestCopy.files.get(attachmentId)
    : undefined;
}
