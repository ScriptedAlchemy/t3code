import * as Schema from "effect/Schema";

import { EnvironmentId, SecretRef, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Identity = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const Origin = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

export const BrowserCredentialUseId = Identity;
export type BrowserCredentialUseId = typeof BrowserCredentialUseId.Type;

/** Host-observed native identity. Renderer generations and displayed URLs cannot mint this. */
export const BrowserCredentialBinding = Schema.Struct({
  version: Schema.Literal(1),
  useId: BrowserCredentialUseId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  executionHostId: Identity,
  adapterId: Identity,
  browserSessionId: Identity,
  sessionGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  profileId: Identity,
  tabId: Identity,
  tabIncarnation: Identity,
  frameId: Identity,
  documentId: Identity,
  fieldId: Identity,
  origin: Origin,
  formActionOrigin: Origin,
  fieldName: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  fieldType: Schema.Literals(["password", "text", "email"]),
});
export type BrowserCredentialBinding = typeof BrowserCredentialBinding.Type;

export const BrowserCredentialPrepareInput = Schema.Struct({
  tabId: Identity,
  selector: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
});
export type BrowserCredentialPrepareInput = typeof BrowserCredentialPrepareInput.Type;

export const BrowserCredentialFillInput = Schema.Struct({
  useId: BrowserCredentialUseId,
  secretRef: SecretRef,
});
export type BrowserCredentialFillInput = typeof BrowserCredentialFillInput.Type;

export const BrowserCredentialReceipt = Schema.Struct({
  useId: BrowserCredentialUseId,
  outcome: Schema.Literals(["filled", "refused", "uncertain"]),
  replayed: Schema.Boolean,
});
export type BrowserCredentialReceipt = typeof BrowserCredentialReceipt.Type;

export const BrowserCredentialRequestInput = Schema.Struct({
  threadId: ThreadId,
  ...BrowserCredentialPrepareInput.fields,
  requestId: Identity,
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type BrowserCredentialRequestInput = typeof BrowserCredentialRequestInput.Type;

export class BrowserCredentialError extends Schema.TaggedError<BrowserCredentialError>()(
  "BrowserCredentialError",
  {
    reason: Schema.Literals([
      "unsupported",
      "unavailable",
      "expired",
      "stale",
      "already_used",
      "active_run_required",
      "permission_denied",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "This browser cannot establish an exact credential destination.";
      case "expired":
        return "The credential destination expired. Capture it again before requesting approval.";
      case "stale":
        return "The browser destination or control changed. Capture it again before requesting approval.";
      case "already_used":
        return "This credential use was already attempted. It cannot send the value again.";
      case "active_run_required":
        return "Credential fill requires an active agent run in this thread.";
      case "permission_denied":
        return "This connection cannot request browser credential use.";
      case "unavailable":
        return "The credential destination is no longer available.";
    }
  }
}
