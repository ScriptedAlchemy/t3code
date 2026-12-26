import type * as SqlClient from "effect/sql/SqlClient";

export const bumpDomainCoreRevision = (sql: SqlClient.SqlClient, threadId: string) => sql`
  INSERT INTO plugin_domain_core_revisions (thread_id, revision) VALUES (${threadId}, 1)
  ON CONFLICT (thread_id) DO UPDATE SET revision = revision + 1
`;
