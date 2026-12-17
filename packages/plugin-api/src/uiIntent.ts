import * as Schema from "effect/Schema";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";

import { freezeContextData } from "./composerContext.ts";
import type { ComposerIntent, ComposerValidationResult } from "./ui.ts";

export const ComposerIntentField = Schema.Literals(["text", "dispatchMode"]);
export type ComposerIntentField = typeof ComposerIntentField.Type;
export const ComposerIntentPatch = Schema.Struct({
  text: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  dispatchMode: Schema.optionalKey(Schema.Literals(["auto", "queue", "steer", "restart"])),
});
export type ComposerIntentPatch = typeof ComposerIntentPatch.Type;
const decodePatch = Schema.decodeUnknownSync(ComposerIntentPatch, { onExcessProperty: "error" });

export interface ComposerPrepareContribution {
  readonly localId: string;
  readonly kind: "composer.intent.prepare";
  readonly prepare: (intent: ComposerIntent) => ComposerIntentPatch;
}

export interface ComposerIntentTransform {
  readonly id: string;
  readonly fields: ReadonlyArray<ComposerIntentField>;
  readonly required: boolean;
  readonly prepare?: ComposerPrepareContribution["prepare"];
}

export type ComposerPreparationResult =
  | {
      readonly decision: "allow";
      readonly intent: ComposerIntent;
      readonly isCurrent: () => boolean;
      readonly hasTransforms: boolean;
    }
  | Extract<ComposerValidationResult, { readonly decision: "reject" }>;

/** The host orders transforms before calling this synchronous, field-owned boundary. */
export function prepareComposerIntent(
  input: ComposerIntent,
  transforms: ReadonlyArray<ComposerIntentTransform>,
  isCurrent: () => boolean,
): ComposerPreparationResult {
  let intent = freezeContextData(structuredClone(input));
  const hasTransforms = transforms.length > 0;
  if (input.submissionTarget === "pending-user-input")
    return { decision: "allow", intent, isCurrent, hasTransforms: false };
  const reject = (id: string | undefined, message: string): ComposerPreparationResult =>
    Object.freeze({ decision: "reject", ...(id && { contributionId: id }), message });
  for (const transform of transforms) {
    if (!isCurrent()) return reject(transform.id, "Composer preparation changed before dispatch.");
    if (!transform.prepare) {
      if (transform.required)
        return reject(
          transform.id,
          `Required composer preparation '${transform.id}' is unavailable.`,
        );
      continue;
    }
    try {
      const result: unknown = transform.prepare(intent);
      if (
        result &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Composer preparation must return a synchronous patch.");
      }
      const patch = decodePatch(result);
      if (
        Object.keys(patch).some((field) => !transform.fields.includes(field as ComposerIntentField))
      )
        throw new Error("Composer preparation changed a field it does not own.");
      intent = freezeContextData({
        ...intent,
        snapshot: { ...intent.snapshot, ...(patch.text !== undefined && { text: patch.text }) },
        ...(patch.dispatchMode !== undefined && { dispatchMode: patch.dispatchMode }),
      });
    } catch {
      return reject(transform.id, `Composer preparation '${transform.id}' failed.`);
    }
  }
  return isCurrent()
    ? Object.freeze({ decision: "allow", intent, isCurrent, hasTransforms })
    : reject(undefined, "Composer preparation changed before dispatch.");
}
