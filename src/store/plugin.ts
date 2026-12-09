import type { FastifyInstance } from 'fastify';
import { openDatabase } from './db.js';
import { runMigrations } from './migrations/index.js';
import { createStore, type Store } from './store.js';
import { systemClock } from './util.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The synchronous SQLite repository bundle (migrated, optionally seeded). */
    store: Store;
  }
}

/**
 * Open the configured DB, run migrations, decorate `app.store`, and register cleanup. Seeds when
 * `SEED_ON_START` (default: seed if empty) and the DB has no tenant row yet. With a directory file
 * (`SEED_FILE`) the file is also applied on every start (see `store.seedOnStart`). Synchronous:
 * every step uses `node:sqlite`'s sync API, so the store is fully live by the time this returns.
 */
export function registerStore(app: FastifyInstance): void {
  const { config } = app;
  const db = openDatabase(config.dbPath);
  runMigrations(db, systemClock);

  const store = createStore(db, {
    tenantId: config.tenantId,
    issuer: config.issuer,
    clock: systemClock,
    ...(config.directory !== undefined ? { directory: config.directory } : {}),
  });

  try {
    if (config.directory) {
      store.assertDirectoryTenant();
    }
    const seedEnabled = config.seedOnStart ?? true;
    if (seedEnabled) {
      const applied = store.seedOnStart();
      if (applied) {
        for (const warning of applied.warnings) {
          app.log.warn({ seedFile: config.seedFile }, `Directory file: ${warning}`);
        }
        for (const r of applied.replaced) {
          app.log.warn(
            r,
            `Directory file replaced an existing ${r.kind} that was not applied from the file`,
          );
        }
        app.log.info(
          {
            seedFile: config.seedFile,
            users: applied.users,
            groups: applied.groups,
            apps: applied.apps,
          },
          'Directory file applied',
        );
      }
    }
  } catch (err) {
    store.close();
    throw err;
  }

  app.decorate('store', store);
  app.addHook('onClose', () => {
    store.close();
  });
}
