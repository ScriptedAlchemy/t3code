import {
  sideChatTurnKey,
  type UnconfirmedSideChatFork,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  CommandId,
  EnvironmentId,
  ForwardCompatibleArray,
  MessageId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isRuntimeModeAbove,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { serializeComposerMessageForServer } from "../lib/composerContext";

const settings = {
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
};

/**
 * Nightlies before 2026-12-29 kept each unconfirmed `/side` question beside the draft, with the side
 * chat it was for. Their composer also took a note above the question.
 */
export const LegacySideQuestionFields = {
  sentSideMessages: Schema.optional(
    ForwardCompatibleArray(
      Schema.Struct({
        targetThreadId: ThreadId,
        commandId: CommandId,
        messageId: MessageId,
        /** The question is also in the draft's own text, perhaps edited since. */
        shown: Schema.optional(Schema.Boolean),
        draft: Schema.Struct({
          text: Schema.String,
          context: Schema.optional(
            Schema.Struct({
              version: Schema.Literal(1),
              records: ForwardCompatibleArray(ComposerContextRecord),
            }),
          ),
          attachments: Schema.Array(DraftComposerAttachmentSchema),
          ...settings,
        }),
      }),
    ).pipe(Schema.catchDecoding(() => Effect.succeedSome([]))),
  ),
  sideQuestionSettings: Schema.optional(
    Schema.Struct(settings).pipe(Schema.catchDecoding(() => Effect.succeedSome({}))),
  ),
};
const LegacyFields = Schema.Struct(LegacySideQuestionFields);
interface SavedDraft extends Schema.Schema.Type<typeof LegacyFields> {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<typeof DraftComposerAttachmentSchema.Type>;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

function splitAtQuestion(text: string): { readonly note: string; readonly question: string } {
  const start = text.search(/^[ \t]*\/(?:side|btw)(?=\s|$)/im);
  return start < 0
    ? { note: text, question: "" }
    : { note: text.slice(0, start).trimEnd(), question: text.slice(start).trimStart() };
}

/**
 * Makes one ordinary draft of what those nightlies saved. Questions go first, since only a message
 * that starts with `/side` is private, and the narrowest saved permission applies.
 */
export function restoreLegacySideQuestions<Draft extends SavedDraft>(source: Draft) {
  const { sentSideMessages = [], sideQuestionSettings, ...draft } = source;
  if (sentSideMessages.length === 0 && sideQuestionSettings === undefined) return draft;
  const { note, question } = splitAtQuestion(source.text);
  const missing = sentSideMessages.filter(
    (sent) => question === "" || !(sent.shown ?? sent.draft.text.trim() === question.trim()),
  );
  const saved = [
    ...sentSideMessages.map((sent) => sent.draft),
    ...(sideQuestionSettings ? [sideQuestionSettings] : []),
  ];
  const parts = [...missing.map((sent) => sent.draft), source];
  const attachments = new Map(
    parts.flatMap((part) => part.attachments).map((attachment) => [attachment.id, attachment]),
  );
  const records = new Map(
    parts
      .flatMap((part) => part.context?.records ?? [])
      .map((record) => [record.contextId, record]),
  );
  const modelSelection =
    source.modelSelection ?? saved.find((entry) => entry.modelSelection)?.modelSelection;
  const interactionMode =
    source.interactionMode ?? saved.find((entry) => entry.interactionMode)?.interactionMode;
  const runtimeMode = [source, ...saved]
    .flatMap((entry) => entry.runtimeMode ?? [])
    .reduce<RuntimeMode | undefined>(
      (narrowest, mode) =>
        narrowest !== undefined && isRuntimeModeAbove(mode, narrowest) ? narrowest : mode,
      undefined,
    );
  return {
    ...draft,
    text: [question, ...missing.map((sent) => sent.draft.text.trim()), note]
      .filter((part) => part !== "")
      .join("\n\n"),
    attachments: [...attachments.values()],
    context: records.size > 0 ? { version: 1, records: [...records.values()] } : undefined,
    ...(modelSelection ? { modelSelection } : {}),
    ...(interactionMode ? { interactionMode } : {}),
    ...(runtimeMode ? { runtimeMode } : {}),
  };
}

const drafts = Schema.Record(Schema.String, Schema.Unknown);
const decodeDocument = Schema.decodeUnknownOption(
  Schema.Struct({
    drafts,
    signedOutDrafts: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ drafts }))),
  }),
);
const decodeLegacyFields = Schema.decodeUnknownOption(LegacyFields);

/** The sends a saved document could not confirm, so that sending one again asks the server first. */
export function legacySideSends(document: unknown): ReadonlyArray<{
  readonly source: ScopedThreadRef;
  readonly fork: UnconfirmedSideChatFork;
  readonly turnKey: string;
}> {
  const saved = Option.getOrUndefined(decodeDocument(document));
  if (!saved) return [];
  return [saved, ...Object.values(saved.signedOutDrafts ?? {})]
    .flatMap((group) => Object.entries(group.drafts))
    .flatMap(([key, draft]) => {
      const separator = key.indexOf(":");
      const sent = Option.getOrUndefined(decodeLegacyFields(draft))?.sentSideMessages ?? [];
      if (separator < 0) return [];
      const source = {
        environmentId: EnvironmentId.make(key.slice(0, separator)),
        threadId: ThreadId.make(key.slice(separator + 1)),
      };
      return sent.flatMap(
        ({ targetThreadId, commandId, messageId, draft: { text, ...content } }) => {
          const command = parseSideChatCommand(text);
          if (!command) return [];
          const { attachments, context } = content;
          return {
            source,
            fork: { targetThreadId, commandId, messageId },
            turnKey: sideChatTurnKey({
              ...serializeComposerMessageForServer(
                restoreAttachmentOnlyBootstrapPrompt(command.prompt, attachments.length > 0),
                context,
              ),
              attachments,
              draftAttachments: attachments,
            }),
          };
        },
      );
    });
}
