import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import {
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { BrowserCredentialBinding } from "./browserCredential.ts";
import { SecretReference } from "./secretReference.ts";

/**
 * Where a consumed secret is written. The approval is bound to exactly one of these at
 * consumption, and the sink is handed it, so an approved read cannot be redirected.
 */
export const SecretDestination = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mcp-server"),
    /** Null for the environment's own server; otherwise the project's override. */
    projectId: Schema.NullOr(ProjectId),
    name: McpServerName,
    /** The URL, or the command with its arguments, that receives the value. */
    target: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("scheduled-task"),
    projectId: ProjectId,
    taskId: ScheduledTaskId,
  }),
  /** A `file` request: the value goes to the owner-only file this card promised the agent. */
  Schema.Struct({
    kind: Schema.Literal("secret-file"),
    threadId: ThreadId,
    turnItemId: TurnItemId,
  }),
  /** The one input the browser host captured; the card shows the user this same binding. */
  Schema.Struct({
    kind: Schema.Literal("browser-field"),
    binding: BrowserCredentialBinding,
  }),
]);
export type SecretDestination = typeof SecretDestination.Type;

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

/** Server stores the value under a one-use SecretRef; the thread learns only status. */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({ type: Schema.Literal("save"), secret: TrimmedNonEmptyString }),
    /** A request with `fields`: one value per field name; an optional field left empty is omitted. */
    Schema.Struct({
      type: Schema.Literal("save"),
      values: Schema.Record(Schema.String, TrimmedNonEmptyString),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Resolve on answer, except for a browser field whose approval is checked at fill time. */
    Schema.Struct({ type: Schema.Literal("reference"), reference: SecretReference }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

/** A key pasted into the composer, kept out of chat in an owner-only file like a `file` answer. */
export const SecretStorePastedInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    value: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  }),
  /** Read once through a configured secret provider; only servers advertising `pastedSecretReferences` accept it. */
  Schema.Struct({ threadId: ThreadId, reference: SecretReference }),
]);
export type SecretStorePastedInput = typeof SecretStorePastedInput.Type;

export const SecretStorePastedResult = Schema.Struct({ file: Schema.String });
export type SecretStorePastedResult = typeof SecretStorePastedResult.Type;

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled:
    "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
  browser_field_ended:
    "The page or browser control changed, or the capture expired. If the secret is still needed, capture the field again and ask with a new clientRequestId.",
} as const;

/**
 * What the agent reads with a saved file. `sudo -S` reads the file only after pam_fprintd gives up,
 * and its prompt stays in the command's output.
 */
export const SECRET_FILE_NOTE =
  "If this is for `sudo -S`: first run `grep -r pam_fprintd /etc/pam.d; fprintd-list $USER` on its own, where sudo will run. If sudo uses pam_fprintd and a finger is enrolled, call `send_to_user` before each sudo: touch the fingerprint reader, or wait 30 seconds for the password to be used.";

const SECRET_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the secret request.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Update the app and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  browser_field_ended:
    "The page changed or time ran out, so nothing was filled. The agent can ask again.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "Could not read the secret from the secret provider.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  not_a_file_request:
    'The user did not save this secret for shell use. Ask again with request_secret and delivery: "file".',
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** The secret provider a `reference_unreadable` answer named. */
    provider: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "reference_unreadable" && this.provider !== undefined) {
      return `Could not read the secret from the secret provider "${this.provider}". Unlock it and try again, or enter the value.`;
    }
    return SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
