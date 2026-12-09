/**
 * Migration 006 — federated sign-in provider on grants.
 *
 * - `authorization_codes.idp` / `refresh_tokens.idp`: the `idp` claim value (`google.com`,
 *   `facebook.com`, `appleid.apple.com` or a custom OIDC issuer) when the grant came from a
 *   simulated federated sign-in. `NULL` for local sign-ins. A refresh rotation copies it forward,
 *   so tokens minted from the refresh token keep the claim.
 *
 * Purely additive and nullable: existing rows and databases keep working unchanged.
 */
export const MIGRATION_006_FEDERATED_IDP = `
ALTER TABLE authorization_codes ADD COLUMN idp TEXT;
ALTER TABLE refresh_tokens ADD COLUMN idp TEXT;
`;
