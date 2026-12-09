/**
 * Migration 009 - authentication methods of an SSO session.
 *
 * - `sessions.amr`: space-separated `amr` values (for example `pwd mfa`) of the sign-in that
 *   established the session, so an app that requires multifactor authentication can tell whether the
 *   session already satisfied it. `NULL` (sessions created before this migration) means "unknown",
 *   which never satisfies MFA.
 *
 * Purely additive and nullable: existing rows and databases keep working unchanged.
 */
export const MIGRATION_009_SESSION_AMR = `
ALTER TABLE sessions ADD COLUMN amr TEXT;
`;
