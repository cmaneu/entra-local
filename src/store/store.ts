import type { ResolvedDirectory } from '../config/directoryFile.js';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { applyDirectory, assertTenantMatches, type DirectoryApplyResult } from './directory.js';
import type { Repositories } from './repositories/index.js';
import { createRepositories } from './repositories/index.js';
import { deleteAppCascade, deleteUserCascade } from './userDeletion.js';
import { reset, type ResetOptions } from './reset.js';
import { seed, type SeedResult } from './seed.js';
import type { Clock } from './util.js';
import { systemClock } from './util.js';

/** The repository bundle plus lifecycle/seed/reset operations decorated onto `app.store`. */
export interface Store extends Repositories {
  readonly db: Database;
  /**
   * Idempotently seed the directory: the built-in fixed-GUID demo directory (unless a directory
   * file is configured without `includeBuiltInSeed`) and, when configured, the directory file.
   */
  seed(): SeedResult;
  /**
   * Start-up seeding. Without a directory file: seed the built-in directory when the DB is empty.
   * With one: seed the built-in directory only on an empty DB and only if the file asks for it,
   * then apply the file. Returns the file's apply result when a file is configured.
   */
  seedOnStart(): DirectoryApplyResult | undefined;
  /** Fail (DirectoryConflictError) when the persisted tenant differs from the configured one. */
  assertDirectoryTenant(): void;
  /** Empty runtime data and (by default) re-seed; preserves the active signing key. */
  reset(options?: Pick<ResetOptions, 'reseed' | 'resetKeys'>): void;
  /**
   * Delete a user together with the rows that reference it without `ON DELETE CASCADE`
   * (authorization codes, refresh tokens, device codes); sessions, memberships and identities
   * cascade. Returns whether the user existed. Records nothing in `deletedItems`.
   */
  deleteUserCascade(id: string): boolean;
  /** Delete an app together with its codes, refresh tokens and device codes. Returns whether the app existed. */
  deleteAppCascade(id: string): boolean;
  /** Close the underlying connection. */
  close(): void;
}

export interface CreateStoreOptions {
  tenantId: string;
  issuer: string;
  /** Injectable clock for deterministic timestamps in tests. Defaults to wall-clock. */
  clock?: Clock;
  /** Validated declarative directory file (`SEED_FILE`); absent keeps the built-in behaviour. */
  directory?: ResolvedDirectory;
}

/**
 * Assemble the store bundle over an already-opened, migrated connection. `seed`/`reset` close over
 * the tenant identity from config so callers need not re-supply it.
 */
export function createStore(db: Database, options: CreateStoreOptions): Store {
  const clock = options.clock ?? systemClock;
  const repositories = createRepositories(db, clock);
  const seedOptions = { tenantId: options.tenantId, issuer: options.issuer };
  const directory = options.directory;

  const assertDirectoryTenant = (): void => {
    if (directory) assertTenantMatches(db, options.tenantId, directory.sourcePath);
  };
  const applyFile = (file: ResolvedDirectory): DirectoryApplyResult =>
    applyDirectory(db, clock, repositories, file, seedOptions);

  const seedAll = (): SeedResult => {
    if (!directory) return seed(db, clock, seedOptions);
    // One transaction (nested calls become savepoints): a conflict leaves the DB as it was.
    return transaction(db, () => {
      assertDirectoryTenant();
      const builtIn = directory.includeBuiltInSeed ? seed(db, clock, seedOptions) : { inserted: 0 };
      return { inserted: builtIn.inserted + applyFile(directory).created };
    });
  };

  return {
    ...repositories,
    db,
    seed: seedAll,
    seedOnStart: () => {
      if (!directory) {
        if (repositories.tenants.getDefault() === undefined) seed(db, clock, seedOptions);
        return undefined;
      }
      return transaction(db, () => {
        assertDirectoryTenant();
        if (directory.includeBuiltInSeed && repositories.tenants.getDefault() === undefined) {
          seed(db, clock, seedOptions);
        }
        return applyFile(directory);
      });
    },
    assertDirectoryTenant,
    deleteUserCascade: (id) => deleteUserCascade(db, repositories, id),
    deleteAppCascade: (id) => deleteAppCascade(db, repositories, id),
    reset: (opts) => {
      if (!directory) {
        reset(db, clock, { ...opts, ...seedOptions });
        return;
      }
      // Clear, then re-seed through the composed path (built-in if allowed + file). The tracking
      // table is cleared with the data it describes.
      // All in one transaction so a failing apply rolls the reset back too.
      transaction(db, () => {
        reset(db, clock, { ...opts, ...seedOptions, reseed: false });
        db.exec('DELETE FROM directory_applied;');
        if (opts?.reseed ?? true) seedAll();
      });
    },
    close: () => db.close(),
  };
}
