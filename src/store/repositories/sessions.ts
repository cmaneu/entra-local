import { randomUUID } from 'node:crypto';
import type { Database } from '../db.js';
import type { NewSession, Session } from '../types.js';
import type { Clock, Row } from '../util.js';
import { reqNum, reqStr } from '../util.js';

function mapSession(row: Row): Session {
  return {
    id: reqStr(row, 'id'),
    userId: reqStr(row, 'user_id'),
    createdAt: reqNum(row, 'created_at'),
    expiresAt: reqNum(row, 'expires_at'),
    amr: typeof row['amr'] === 'string' && row['amr'] !== '' ? row['amr'].split(' ') : [],
  };
}

export interface SessionsRepository {
  create(input: NewSession): Session;
  get(id: string): Session | undefined;
  /** Record the `amr` values of a session (after a step-up such as an MFA challenge). */
  setAmr(id: string, amr: readonly string[]): void;
  delete(id: string): boolean;
  /** Delete every SSO session of a user. Returns the number of rows deleted. */
  deleteForUser(userId: string): number;
  deleteExpired(now: number): number;
}

export function createSessionsRepository(db: Database, clock: Clock): SessionsRepository {
  const insertStmt = db.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at, amr) VALUES (?, ?, ?, ?, ?)',
  );
  const selectById = db.prepare('SELECT * FROM sessions WHERE id = ?');
  const setAmrStmt = db.prepare('UPDATE sessions SET amr = ? WHERE id = ?');
  const deleteStmt = db.prepare('DELETE FROM sessions WHERE id = ?');
  const deleteForUserStmt = db.prepare('DELETE FROM sessions WHERE user_id = ?');
  const deleteExpiredStmt = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  const repo: SessionsRepository = {
    create(input) {
      const id = input.id ?? randomUUID();
      insertStmt.run(
        id,
        input.userId,
        clock(),
        input.expiresAt,
        input.amr && input.amr.length > 0 ? input.amr.join(' ') : null,
      );
      return repo.get(id) as Session;
    },
    get(id) {
      const row = selectById.get(id) as Row | undefined;
      return row ? mapSession(row) : undefined;
    },
    setAmr(id, amr) {
      setAmrStmt.run(amr.length > 0 ? amr.join(' ') : null, id);
    },
    delete(id) {
      return Number(deleteStmt.run(id).changes) > 0;
    },
    deleteForUser(userId) {
      return Number(deleteForUserStmt.run(userId).changes);
    },
    deleteExpired(now) {
      return Number(deleteExpiredStmt.run(now).changes);
    },
  };

  return repo;
}
