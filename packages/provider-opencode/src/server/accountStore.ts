import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

export const accountPaths = Effect.fn("OpenCode.accountPaths")(function* (env: NodeJS.ProcessEnv) {
  const path = yield* Path.Path;
  const dataHome =
    env.XDG_DATA_HOME ||
    path.join(env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory), ".local", "share");
  const file = env.OPENCODE_DB ?? "opencode.db";
  return {
    absoluteDataHome: path.isAbsolute(dataHome),
    authPath: path.join(dataHome, "opencode", "auth.json"),
    databasePath:
      env.OPENCODE_AUTH_CONTENT || file === ":memory:"
        ? undefined
        : path.resolve(dataHome, "opencode", file),
  };
});

class OpenCodeCredentialReadError extends Schema.TaggedError<OpenCodeCredentialReadError>()(
  "OpenCodeCredentialReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read OpenCode credentials from ${this.databasePath}.`;
  }
}

export const readCredential = <T>(databasePath: string, read: (db: NodeSqlite.DatabaseSync) => T) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        return read(database);
      } finally {
        database.close();
      }
    },
    catch: (cause) => new OpenCodeCredentialReadError({ databasePath, cause }),
  });
