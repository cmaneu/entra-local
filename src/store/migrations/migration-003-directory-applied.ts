/**
 * Migration 003 — tracking table for entities applied from the declarative directory file
 * (`SEED_FILE`, spec 2026-12-05_40-external-id-directory-seed-file).
 *
 * One row per top-level entity (`user`, `group`, `app`) the file declared on its last apply. On the
 * next apply, tracked entities that are no longer declared are pruned; entities never applied from
 * the file (portal-created, self-signed-up) have no row here and are never pruned. There is no
 * foreign key on purpose: the row must outlive nothing and block nothing — it is bookkeeping.
 *
 * Purely additive: existing databases keep working and the table stays empty without a file.
 */
export const MIGRATION_003_DIRECTORY_APPLIED = `
CREATE TABLE directory_applied (
  kind       TEXT NOT NULL CHECK (kind IN ('user', 'group', 'app')),
  id         TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
`;
