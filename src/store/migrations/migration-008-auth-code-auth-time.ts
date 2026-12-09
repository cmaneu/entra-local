/**
 * Migration 008 - sign-in time on authorization codes.
 *
 * - `authorization_codes.auth_time`: epoch seconds of the interactive sign-in the code was issued
 *   from (the SSO session's creation time), sourced into the `auth_time` claim. `NULL` keeps the
 *   old behaviour (the claim, when configured, defaults to the issue time).
 * - `authorization_codes.auth_time_claim`: `1` when the authorize request carried `max_age`, which
 *   makes the ID token carry `auth_time` (OpenID Connect Core 3.1.2.1).
 *
 * Purely additive and nullable: existing rows and databases keep working unchanged.
 */
export const MIGRATION_008_AUTH_CODE_AUTH_TIME = `
ALTER TABLE authorization_codes ADD COLUMN auth_time INTEGER;
ALTER TABLE authorization_codes ADD COLUMN auth_time_claim INTEGER NOT NULL DEFAULT 0;
`;
