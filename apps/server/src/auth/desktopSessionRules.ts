// apps/desktop/src/backend/DesktopTokenAfterExit.tla.ts model-checks these functions, so this file
// imports nothing at runtime.

const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

/** Whether a server ends this session as it starts: a desktop app's own. */
export const endsAtServerStart = (
  session: { readonly method: string; readonly subject: string },
  sharedHomeSubject: string,
): boolean =>
  session.method === "bearer-access-token" &&
  (session.subject === DESKTOP_BOOTSTRAP_SUBJECT || session.subject === sharedHomeSubject);

/** Whether a login with this grant revokes the sessions its subject already has. */
export const replacesEarlierSessions = (grantMethod: string): boolean =>
  grantMethod === "desktop-bootstrap";
