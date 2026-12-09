/**
 * Migration 004 — External ID (CIAM) directory model (spec 2026-12-05_40-external-id-ciam-directory).
 *
 * - `users.custom_attributes`: JSON object of extension attribute values keyed by short name
 *   (nullable; `NULL` means none). The `extension_<appId>_<Name>` form is only a wire name.
 * - `user_identities`: sign-in identities (`emailAddress` / `userName`; validated in code against `SIGN_IN_TYPES`, no CHECK) of a user, as in Graph's
 *   `identities`. `(issuer, issuer_assigned_id)` is unique and compared case-insensitively.
 * - `deleted_items`: soft-delete bookkeeping (id, kind, deletion time) for later Graph restore /
 *   permanent-delete support; deliberately holds no profile data.
 *
 * Purely additive: existing databases keep working and the new structures stay empty until used.
 */
export const MIGRATION_004_CIAM_DIRECTORY = `
ALTER TABLE users ADD COLUMN custom_attributes TEXT;

CREATE TABLE user_identities (
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sign_in_type       TEXT NOT NULL,
  issuer             TEXT NOT NULL COLLATE NOCASE,
  issuer_assigned_id TEXT NOT NULL COLLATE NOCASE,
  UNIQUE (issuer, issuer_assigned_id)
);
CREATE INDEX idx_user_identities_user ON user_identities(user_id);

CREATE TABLE deleted_items (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
);
`;
