import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/store/db.js';
import { openDatabase } from '../../src/store/db.js';
import { MIGRATIONS, runMigrations } from '../../src/store/migrations/index.js';
import { SIGN_IN_TYPES } from '../../src/store/types.js';
import { createStore } from '../../src/store/store.js';
import { TEST_TENANT_ID, TMP_DIR } from '../helpers/constants.js';

const opened: { db: Database; path: string }[] = [];

afterEach(() => {
  for (const { db, path } of opened.splice(0)) {
    db.close();
    rmSync(path, { force: true });
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
  }
});

function newDb(): Database {
  mkdirSync(TMP_DIR, { recursive: true });
  const path = join(TMP_DIR, `${randomUUID()}.db`);
  const db = openDatabase(path);
  opened.push({ db, path });
  return db;
}

function recorded(db: Database): { version: number; name: string | null }[] {
  return (
    db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as {
      version: number;
      name: string | null;
    }[]
  ).map((r) => ({ version: Number(r.version), name: r.name }));
}

/** Simulate a database written by the build before `name` existed: apply versions, no names. */
function legacyDb(versions: readonly { sql: string; as: number }[]): Database {
  const db = newDb();
  db.exec(
    'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);',
  );
  for (const v of versions) {
    db.exec(v.sql);
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, 1)').run(v.as);
  }
  return db;
}

const sqlOf = (version: number): string => MIGRATIONS.find((m) => m.version === version)!.sql;

describe('migration runner: names', () => {
  it('migrations are numbered consecutively and named', () => {
    expect(MIGRATIONS.map((m) => [m.version, m.name])).toEqual([
      [1, 'initial'],
      [2, 'token-config'],
      [3, 'directory-applied'],
      [4, 'ciam-directory'],
      [5, 'app-access-token-version'],
      [6, 'federated-idp'],
      [7, 'auth-code-amr'],
      [8, 'auth-code-auth-time'],
      [9, 'session-amr'],
    ]);
  });

  it('a fresh database records every version with its name', () => {
    const db = newDb();
    expect(runMigrations(db, () => 1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(recorded(db)).toEqual(MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
    expect(runMigrations(db, () => 2)).toEqual([]);
  });

  it('a pre-name database (versions 1-2, no names) is backfilled and then upgraded', () => {
    const db = legacyDb([
      { sql: sqlOf(1), as: 1 },
      { sql: sqlOf(2), as: 2 },
    ]);
    expect(runMigrations(db, () => 2)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(recorded(db)).toEqual(MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
  });

  it('a database at 8 without 7 gets 7 (and 9) applied', () => {
    const db = newDb();
    db.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, name TEXT);',
    );
    for (const m of MIGRATIONS.filter((x) => [1, 2, 3, 4, 5, 6, 8].includes(x.version))) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at, name) VALUES (?, 1, ?)').run(
        m.version,
        m.name,
      );
    }
    expect(runMigrations(db, () => 2)).toEqual([7, 9]);
    expect(recorded(db).map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(() => db.prepare('SELECT amr FROM authorization_codes').all()).not.toThrow();
    expect(() => db.prepare('SELECT amr FROM sessions').all()).not.toThrow();
  });

  it("another lineage's version 3 fails with a reset hint", () => {
    const db = legacyDb([
      { sql: sqlOf(1), as: 1 },
      { sql: sqlOf(2), as: 2 },
      { sql: 'CREATE TABLE user_app_roles (x TEXT);', as: 3 },
    ]);
    expect(() => runMigrations(db, () => 2)).toThrow(/migration 3 does not match.*DB_PATH/s);
  });

  it('a recorded name that differs from the code fails fast', () => {
    const db = newDb();
    runMigrations(db, () => 1);
    db.prepare("UPDATE schema_migrations SET name = 'something-else' WHERE version = 2").run();
    expect(() => runMigrations(db, () => 2)).toThrow(/migration 2 does not match.*something-else/s);
  });

  it('a name mismatch fails before any migration runs and names DB_PATH', () => {
    const db = newDb();
    // Version 1 applied by "another build" under a different name; the rest are still pending.
    db.exec(sqlOf(1));
    db.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, name TEXT);',
    );
    db.prepare('INSERT INTO schema_migrations (version, applied_at, name) VALUES (1, 1, ?)').run(
      'something-else',
    );
    expect(() => runMigrations(db, () => 2)).toThrow(/migration 1 does not match.*DB_PATH/s);
    expect(recorded(db)).toEqual([{ version: 1, name: 'something-else' }]);
  });

  it('a version unknown to this build (applied by a newer build) is left alone', () => {
    const db = newDb();
    runMigrations(db, () => 1);
    db.prepare('INSERT INTO schema_migrations (version, applied_at, name) VALUES (999, 1, ?)').run(
      'from-the-future',
    );
    expect(runMigrations(db, () => 2)).toEqual([]);
    expect(recorded(db)).toEqual(
      [
        ...MIGRATIONS.map((m) => ({ version: m.version, name: m.name })),
        { version: 999, name: 'from-the-future' },
      ].sort((a, b) => a.version - b.version),
    );
  });

  it('a name-less row outside versions 1-2 fails', () => {
    const db = newDb();
    runMigrations(db, () => 1);
    db.prepare('UPDATE schema_migrations SET name = NULL WHERE version = 3').run();
    expect(() => runMigrations(db, () => 2)).toThrow(/migration 3 does not match/);
  });
});

describe('sign-in type validation (no CHECK in the schema)', () => {
  it('rejects an unsupported type in code, accepts the exported list', () => {
    const db = newDb();
    runMigrations(db, () => 1);
    const store = createStore(db, {
      tenantId: TEST_TENANT_ID,
      issuer: `http://localhost/${TEST_TENANT_ID}/v2.0`,
      clock: () => 1,
    });
    store.seed();
    const user = store.users.list({})[0]!;
    expect(SIGN_IN_TYPES).toEqual(['emailAddress', 'userName', 'federated']);
    for (const signInType of SIGN_IN_TYPES) {
      store.users.replaceIdentities(user.id, [
        { signInType, issuer: 'contoso.test', issuerAssignedId: 'a@contoso.test' },
      ]);
    }
    expect(() =>
      store.users.replaceIdentities(user.id, [
        { signInType: 'bogus' as never, issuer: 'x', issuerAssignedId: 'y' },
      ]),
    ).toThrow(/Unsupported sign-in type "bogus"/);
  });
});
