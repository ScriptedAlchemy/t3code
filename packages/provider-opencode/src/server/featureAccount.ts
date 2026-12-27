import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { accountPaths, readCredential } from "./accountStore.ts";
import type { OpenCode2Connection } from "./v2/OpenCode2Server.ts";

// Other fields, such as metadata.orgID or configuration, change how OpenCode
// sends the request, so the key alone would not reach the selected account.
const SavedKeyRow = Schema.Struct({
  value: Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("key"),
      key: Schema.String,
      metadata: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            server: Schema.optionalKey(Schema.Literal("https://opencode.ai/console")),
          }),
        ),
      ),
    }),
  ),
});
const decodeSavedKeyRow = Schema.decodeUnknownOption(SavedKeyRow, { onExcessProperty: "error" });

export const readFeatureAccount = Effect.fn("readFeatureAccount")(function* (input: {
  readonly connection: Pick<OpenCode2Connection, "environment" | "external">;
  readonly integrationId: string;
  readonly credentialId: string;
}) {
  const { environment, external } = input.connection;
  if (external) return undefined;
  const { absoluteDataHome, databasePath } = yield* accountPaths(environment);
  // A relative data home resolves against OpenCode's working directory.
  if (!databasePath || !absoluteDataHome) return undefined;
  const row = yield* readCredential(databasePath, (database) => {
    // OpenCode's schema does not enforce one active credential per integration.
    return database
      .prepare(
        `SELECT value FROM credential
         WHERE id = :credentialId AND integration_id = :integrationId AND active = 1
           AND NOT EXISTS (
             SELECT 1 FROM credential AS other
             WHERE other.integration_id = :integrationId
               AND other.id <> :credentialId AND other.active = 1
           )`,
      )
      .get({ credentialId: input.credentialId, integrationId: input.integrationId });
  }).pipe(Effect.orElseSucceed(() => undefined));

  const key = Option.getOrUndefined(decodeSavedKeyRow(row))?.value.key.trim();
  return key ? Redacted.make(key, { label: "OpenCode account key" }) : undefined;
});
