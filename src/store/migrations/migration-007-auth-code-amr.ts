/**
 * Migration 007 — authentication methods of an authorization code.
 *
 * - `authorization_codes.amr`: space-separated `amr` values (for example `pwd mfa`) recorded when a
 *   hosted sign-in finished a multifactor challenge, so the token endpoint can emit the `amr` claim.
 *   `NULL` for every other sign-in (the emulator then emits no `amr`, as before).
 *
 * Purely additive and nullable: existing rows and databases keep working unchanged.
 */
export const MIGRATION_007_AUTH_CODE_AMR = `
ALTER TABLE authorization_codes ADD COLUMN amr TEXT;
`;
