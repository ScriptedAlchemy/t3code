import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, PersistChatAttachmentsError } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Base64 from "effect/encoding/Base64";

import {
  attachmentRelativePath,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { fileRemovalState, firstUsableFileId } from "../orchestration-v2/RemovalGuards.ts";

export const persistChatAttachments = Effect.fn("PersistChatAttachments.persistAll")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly attachments: ReadonlyArray<{
      readonly type: "image";
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly dataUrl: string;
    }>;
  }) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* Effect.forEach(
      input.attachments.map((attachment, index) => ({ attachment, index })),
      Effect.fn("PersistChatAttachments.persist")(function* ({ attachment, index }) {
        const parsed = parseBase64DataUrl(attachment.dataUrl);
        if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
          return yield* new PersistChatAttachmentsError({
            message: `Attachment ${attachment.name} has an invalid image payload.`,
          });
        }
        const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Attachment ${attachment.name} is not valid base64.`,
                cause,
              }),
          ),
        );
        if (bytes.byteLength !== attachment.sizeBytes) {
          return yield* new PersistChatAttachmentsError({
            message: `Attachment ${attachment.name} size does not match its payload.`,
          });
        }
        const key = chatAttachmentStableKey(input.messageId, index, bytes);
        const failed = (cause: unknown) =>
          new PersistChatAttachmentsError({
            message: `Could not persist attachment ${attachment.name}.`,
            cause,
          });
        const storedAs = (id: string) => {
          const persisted = {
            type: "image" as const,
            id: ChatAttachmentId.make(id),
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          };
          return {
            persisted,
            file: path.join(config.attachmentsDir, attachmentRelativePath(persisted)!),
          };
        };
        const remove = (id: string) =>
          fileSystem.remove(storedAs(id).file, { force: true }).pipe(Effect.mapError(failed));
        // An image taken out of a queued message and added back must not reuse the leaving file's
        // id. A cleanup can claim an id while its file is written, so look at it again afterwards.
        while (true) {
          const { id, claimed } = yield* firstUsableFileId((attempt) =>
            createDeterministicAttachmentId(
              input.threadId,
              attempt === 0 ? key : `${key}:${attempt}`,
            ),
          ).pipe(Effect.mapError(failed));
          if (id === null) {
            return yield* new PersistChatAttachmentsError({
              message: "Could not allocate an attachment identifier.",
            });
          }
          // Nothing live can use a claimed file, so what a write put back there goes again.
          for (const gone of claimed) yield* remove(gone);
          const { persisted, file } = storedAs(id);
          yield* fileSystem.writeFile(file, bytes).pipe(Effect.mapError(failed));
          const state = yield* fileRemovalState(id).pipe(Effect.mapError(failed));
          if (state === "free") return persisted;
          // Another upload may already use this image's file, so only a claimed one goes.
          if (state === "claimed") yield* remove(id);
        }
      }),
      { concurrency: 2 },
    );
  },
);
