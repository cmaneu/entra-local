/**
 * Migration 005 — per-app access-token version.
 *
 * - `app_registrations.access_token_version`: the app's `requestedAccessTokenVersion` (1, 2 or
 *   `NULL` for "not set"). It decides the `aud` of client-credentials access tokens issued for the
 *   app as resource: v2 carries the app's appId GUID, v1 the requested resource identifier. `NULL`
 *   keeps the default (the requested identifier, or v2 in an External ID directory).
 *
 * Purely additive and nullable: existing rows and databases keep working unchanged.
 */
export const MIGRATION_005_APP_ACCESS_TOKEN_VERSION = `
ALTER TABLE app_registrations ADD COLUMN access_token_version INTEGER;
`;
