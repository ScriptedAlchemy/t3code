import type { ComposerContextRecord, EnvironmentId, PluginContextRecord } from "@t3tools/contracts";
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
