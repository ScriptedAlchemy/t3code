import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { PluginContextSource } from "@t3tools/contracts/composerContext";
import { PluginOperationScope } from "@t3tools/contracts/plugins";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const id = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(512));
export const ComposerContextDraft = Schema.Struct({
  scope: PluginOperationScope,
  pluginId: id,
  releaseId: id,
  codecId: id,
  generation: id,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  sessionId: AuthSessionId,
  projectCreatedAt: id,
  threadCreatedAt: id,
  workspaceRoot: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  worktreePath: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
  label: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(200)),
  reference: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
  command: id.check(Schema.isPattern(/^[^/\s\p{Cc}\p{Cf}][^\p{Cc}\p{Cf}]*$/u)),
  source: PluginContextSource,
});
export type ComposerContextDraft = typeof ComposerContextDraft.Type;
const decodeDraft = Schema.decodeUnknownOption(ComposerContextDraft, { onExcessProperty: "error" });
export const isComposerContextDraft = (value: unknown): value is ComposerContextDraft =>
  Option.isSome(decodeDraft(value));
