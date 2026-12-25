import * as Schema from "effect/Schema";

import { electronErrorText } from "../../lib/electronError";

/** Its message is the desktop app's own, already in the user's language. */
export class DesktopPrimaryTokenError extends Schema.TaggedError<DesktopPrimaryTokenError>()(
  "DesktopPrimaryTokenError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Resolves once the desktop app's own server is ready. Do not keep the result: during an outage
 * another app's server may answer on the port, and only the desktop app knows.
 */
export async function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  try {
    return (await window.desktopBridge?.getLocalEnvironmentBearerToken()) ?? null;
  } catch (cause) {
    throw new DesktopPrimaryTokenError({ detail: electronErrorText(cause), cause });
  }
}
