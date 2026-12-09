import type { Database } from './db.js';
import { transaction } from './db.js';
import type { Repositories } from './repositories/index.js';

/**
 * Tables that reference `users(id)` (or `app_registrations(app_id)`) without `ON DELETE CASCADE`.
 * Sessions, group memberships and sign-in identities cascade on their own.
 */
const GRANT_TABLES = ['authorization_codes', 'refresh_tokens', 'device_codes'] as const;

/** Delete the grants (codes, refresh tokens, device codes) that reference a user or an app. */
export function deleteGrants(db: Database, column: 'user_id' | 'app_id', id: string): void {
  for (const table of GRANT_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
  }
}

/** Delete a user and its dependents in one transaction. Returns whether the user existed. */
export function deleteUserCascade(db: Database, repos: Repositories, id: string): boolean {
  return transaction(db, () => {
    deleteGrants(db, 'user_id', id);
    return repos.users.delete(id);
  });
}

/** Delete an app and the grants issued to it in one transaction. Returns whether the app existed. */
export function deleteAppCascade(db: Database, repos: Repositories, id: string): boolean {
  return transaction(db, () => {
    deleteGrants(db, 'app_id', id);
    return repos.apps.delete(id);
  });
}
