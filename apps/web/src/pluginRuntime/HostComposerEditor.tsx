import type { ComposerEditorState } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FileContextRecord,
  ImageContextRecord,
  PluginContextRecord,
  PreviewAnnotationContextRecord,
  ReviewCommentContextRecord,
  TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import { useComposerController } from "@t3tools/plugin-api/ui";
import { useGT } from "gt-react";
import { createContext, use, useEffect, useRef, useState } from "react";

import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../components/ComposerPromptEditorTiptap";
import type {
  ComposerDraftContextRecord,
  ComposerDraftContextRecords,
} from "../components/composerContextPresentation";
import { collapseExpandedComposerCursor } from "../composer-logic";
import {
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "../lib/composerContextRecords";

/**
 * What the native host lends the page's editor for one draft: the caret, the records its chips
 * name and the provider's skills, and a way to report the caret back. Nothing else is reachable.
 */
export interface HostEditorCapabilities {
  readonly state: ComposerEditorState;
  readonly select: (selection: { readonly start: number; readonly end: number }) => void;
}

export const HostEditorCapabilitiesContext = createContext<HostEditorCapabilities | null>(null);

/**
 * The records web's editor draws from what a native draft holds, through web's own conversions.
 * A file chip is an attachment the server already holds, so it never asks to be attached again.
 * An image chip draws the bounded thumbnail the native client made of it, as web draws an image
 * it has no bytes for when there is none.
 */
export function hostDraftRecords(
  records: ComposerEditorState["records"],
  threadId: ThreadId | null,
  attachments: ComposerEditorState["attachments"] = [],
): ComposerDraftContextRecords {
  const drawn = new Map<string, ComposerDraftContextRecord>();
  for (const record of records) {
    switch (record.kind) {
      case "thread":
      case "environment":
        drawn.set(record.contextId, { kind: record.kind, record } as ComposerDraftContextRecord);
        break;
      case "plugin":
        if ("pluginId" in record)
          drawn.set(record.contextId, { kind: "plugin", record: record as PluginContextRecord });
        break;
      case "terminal":
        if (threadId !== null)
          drawn.set(record.contextId, {
            kind: "terminal",
            record: terminalContextDraftFromRecord(record as TerminalContextRecord, threadId),
          });
        break;
      case "review-comment":
        drawn.set(record.contextId, {
          kind: "review-comment",
          record: reviewCommentFromRecord(record as ReviewCommentContextRecord),
        });
        break;
      case "preview-annotation":
        drawn.set(record.contextId, {
          kind: "preview-annotation",
          record: previewAnnotationFromRecord(record as PreviewAnnotationContextRecord),
        });
        break;
      case "image": {
        const image = record as ImageContextRecord;
        drawn.set(record.contextId, {
          kind: "image",
          contextId: image.contextId,
          record: {
            type: "image",
            id: image.attachmentId,
            name: image.name,
            mimeType: image.mimeType,
            sizeBytes: image.sizeBytes,
            previewUrl:
              attachments.find(({ attachment }) => attachment.id === image.attachmentId)
                ?.thumbnail ?? "",
            file: null,
            uploadedAttachmentId: image.attachmentId,
          },
        });
        break;
      }
      case "file": {
        const file = record as FileContextRecord;
        drawn.set(record.contextId, {
          kind: "file",
          contextId: file.contextId,
          record: {
            type: "file",
            id: file.attachmentId,
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            file: null,
            uploadedAttachmentId: file.attachmentId,
          },
        });
        break;
      }
    }
  }
  return drawn;
}

/**
 * Web's own composer editor over the native draft, as the active editor a plugin's editor wraps
 * or falls back to. Typing shows at once; the host's echo of each edit is skipped, and any other
 * change of the draft, such as a native menu pick, dictation or a restore, replaces the text and
 * caret.
 */
export function HostComposerEditor() {
  const gt = useGT();
  const host = use(HostEditorCapabilitiesContext);
  const { snapshot, actions } = useComposerController();
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const caretOf = (text: string) =>
    collapseExpandedComposerCursor(text, host?.state.selection.end ?? text.length);
  const [prompt, setPrompt] = useState(() => ({
    value: snapshot.text,
    cursor: caretOf(snapshot.text),
  }));
  const sent = useRef<string[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- adopts draft changes the native host made, not echoes of this editor's own edits
  useEffect(() => {
    const echo = sent.current.indexOf(snapshot.text);
    if (echo >= 0) {
      sent.current = sent.current.slice(echo + 1);
      return;
    }
    sent.current = [];
    setPrompt({ value: snapshot.text, cursor: caretOf(snapshot.text) });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the caret is adopted with the text it belongs to
  }, [snapshot.text]);
  return (
    <ComposerPromptEditorTiptap
      editorRef={editorRef}
      draftKey={snapshot.draftKey}
      value={prompt.value}
      cursor={prompt.cursor}
      contextRecords={hostDraftRecords(
        host?.state.records ?? [],
        snapshot.threadId === null ? null : (snapshot.threadId as ThreadId),
        host?.state.attachments,
      )}
      skills={host?.state.skills ?? []}
      disabled={!snapshot.canEdit}
      placeholder={gt`Message`}
      ariaLabel={gt`Message`}
      onChange={(value, cursor, expandedCursor, _adjacent, _contextIds, textChanged) => {
        setPrompt({ value, cursor });
        if (textChanged && actions.replaceText(value) !== false) sent.current.push(value);
        host?.select({ start: expandedCursor, end: expandedCursor });
      }}
      // Pasted files and images belong to the native composer's attachments; text pastes as typed.
      onPaste={() => {}}
    />
  );
}
