import type { Database } from '../db.js';
import { transaction } from '../db.js';
import type { Clock } from '../util.js';
import { MIGRATION_001_INITIAL } from './migration-001-initial.js';
import { MIGRATION_002_TOKEN_CONFIG } from './migration-002-token-config.js';
import { MIGRATION_003_DIRECTORY_APPLIED } from './migration-003-directory-applied.js';
import { MIGRATION_004_CIAM_DIRECTORY } from './migration-004-ciam-directory.js';
import { MIGRATION_005_APP_ACCESS_TOKEN_VERSION } from './migration-005-app-access-token-version.js';
import { MIGRATION_006_FEDERATED_IDP } from './migration-006-federated-idp.js';
import { MIGRATION_007_AUTH_CODE_AMR } from './migration-007-auth-code-amr.js';
import { MIGRATION_008_AUTH_CODE_AUTH_TIME } from './migration-008-auth-code-auth-time.js';
import { MIGRATION_009_SESSION_AMR } from './migration-009-session-amr.js';

/** A forward-only migration: a version number and the SQL that brings the schema to it. */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered list of forward-only migrations. Append new entries; never edit or reorder existing.
 *
 * The runner records each name and refuses to start when a recorded name differs from the code's
 * name for that version.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: MIGRATION_001_INITIAL },
  { version: 2, name: 'token-config', sql: MIGRATION_002_TOKEN_CONFIG },
  { version: 3, name: 'directory-applied', sql: MIGRATION_003_DIRECTORY_APPLIED },
  { version: 4, name: 'ciam-directory', sql: MIGRATION_004_CIAM_DIRECTORY },
  { version: 5, name: 'app-access-token-version', sql: MIGRATION_005_APP_ACCESS_TOKEN_VERSION },
  { version: 6, name: 'federated-idp', sql: MIGRATION_006_FEDERATED_IDP },
  { version: 7, name: 'auth-code-amr', sql: MIGRATION_007_AUTH_CODE_AMR },
  { version: 8, name: 'auth-code-auth-time', sql: MIGRATION_008_AUTH_CODE_AUTH_TIME },
  { version: 9, name: 'session-amr', sql: MIGRATION_009_SESSION_AMR },
];

/** Versions whose pre-name rows (written before `schema_migrations.name` existed) are the pre-existing rows 1-2. */
const VERSIONS_BEFORE_NAME_COLUMN = new Set([1, 2]);

/** Ensure the migration-tracking table exists and carries the `name` column (added idempotently). */
function ensureMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL,
      name       TEXT
    );
  `);
  const columns = db.prepare('PRAGMA table_info(schema_migrations)').all();
  if (!columns.some((c) => c.name === 'name')) {
    try {
      db.exec('ALTER TABLE schema_migrations ADD COLUMN name TEXT');
    } catch (err) {
      // A concurrent boot may have added the column between the check and the ALTER.
      if (!(err instanceof Error) || !/duplicate column name/i.test(err.message)) throw err;
    }
  }
}

function mismatchError(
  version: number,
  recorded: string | null,
  expected: string | undefined,
): Error {
  const found = recorded === null ? 'no recorded name' : `"${recorded}"`;
  const want =
    expected === undefined ? 'no such migration in this build' : `"${expected}" in this build`;
  return new Error(
    `Database migration ${version} does not match this build: it has ${found}, expected ${want}. ` +
      `The database was created by a different version or lineage of entra-local. ` +
      `Delete the database file (DB_PATH, default ./data/entra-local.db) or point DB_PATH at a fresh file ` +
      `(a directory file, SEED_FILE, restores its data on the next start).`,
  );
}

/**
 * Verify the recorded migrations against the code, fail fast on a mismatch, and heal what is safe:
 * rows 1-2 without a name (written before the column existed) get theirs.
 */
function reconcileApplied(db: Database): void {
  const byVersion = new Map(MIGRATIONS.map((m) => [m.version, m.name]));
  transaction(db, () => {
    const rows = () =>
      db.prepare('SELECT version, name FROM schema_migrations').all() as {
        version: number;
        name: string | null;
      }[];

    for (const row of rows()) {
      const version = Number(row.version);
      const expected = byVersion.get(version);
      if (row.name === null) {
        if (expected !== undefined && VERSIONS_BEFORE_NAME_COLUMN.has(version)) {
          db.prepare('UPDATE schema_migrations SET name = ? WHERE version = ?').run(
            expected,
            version,
          );
          continue;
        }
        throw mismatchError(version, null, expected);
      }
      // A version this build does not know is left alone (a newer build ran here); a known
      // version must carry the same name.
      if (expected !== undefined && row.name !== expected) {
        throw mismatchError(version, row.name, expected);
      }
    }
  });
}

/** Return the set of already-applied migration versions. */
function appliedVersions(db: Database): Set<number> {
  const rows = db.prepare('SELECT version FROM schema_migrations').all();
  return new Set(rows.map((r) => Number(r.version)));
}

/**
 * Apply all pending migrations in order, each inside its own transaction, recording the applied
 * version and name in `schema_migrations`. Idempotent: a re-boot against an up-to-date DB is a
 * no-op. Throws when an applied migration's recorded name differs from the code's (see
 * `reconcileApplied`). Returns the list of versions applied during this call.
 */
export function runMigrations(db: Database, clock: Clock): number[] {
  ensureMigrationsTable(db);
  reconcileApplied(db);
  const applied = appliedVersions(db);
  const insert = db.prepare(
    'INSERT INTO schema_migrations (version, applied_at, name) VALUES (?, ?, ?)',
  );
  const pending = MIGRATIONS.filter((m) => !applied.has(m.version)).sort(
    (a, b) => a.version - b.version,
  );

  const ranVersions: number[] = [];
  for (const migration of pending) {
    transaction(db, () => {
      db.exec(migration.sql);
      insert.run(migration.version, clock(), migration.name);
    });
    ranVersions.push(migration.version);
  }
  return ranVersions;
}
