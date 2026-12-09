import type { Database } from '../db.js';
import type { DeletedItem } from '../types.js';
import type { Clock, Row } from '../util.js';
import { reqNum, reqStr } from '../util.js';

function mapDeletedItem(row: Row): DeletedItem {
  return {
    id: reqStr(row, 'id'),
    kind: reqStr(row, 'kind'),
    deletedAt: reqNum(row, 'deleted_at'),
  };
}

/** Bookkeeping for soft-deleted directory objects: id, kind and deletion time only. */
export interface DeletedItemsRepository {
  /** Record (or re-record, refreshing the time) a deletion. */
  record(id: string, kind: string): DeletedItem;
  get(id: string): DeletedItem | undefined;
  /** Deleted items, oldest first, optionally restricted to one `kind`. */
  list(kind?: string): DeletedItem[];
  /** Forget a deletion (after a restore or a permanent delete). */
  remove(id: string): boolean;
}

export function createDeletedItemsRepository(db: Database, clock: Clock): DeletedItemsRepository {
  const upsertStmt = db.prepare(
    `INSERT INTO deleted_items (id, kind, deleted_at) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, deleted_at = excluded.deleted_at`,
  );
  const selectById = db.prepare('SELECT * FROM deleted_items WHERE id = ?');
  const selectAll = db.prepare('SELECT * FROM deleted_items ORDER BY deleted_at, id');
  const selectByKind = db.prepare(
    'SELECT * FROM deleted_items WHERE kind = ? ORDER BY deleted_at, id',
  );
  const deleteStmt = db.prepare('DELETE FROM deleted_items WHERE id = ?');

  const repo: DeletedItemsRepository = {
    record(id, kind) {
      upsertStmt.run(id, kind, clock());
      return repo.get(id) as DeletedItem;
    },
    get(id) {
      const row = selectById.get(id) as Row | undefined;
      return row ? mapDeletedItem(row) : undefined;
    },
    list(kind) {
      const rows = (kind === undefined ? selectAll.all() : selectByKind.all(kind)) as Row[];
      return rows.map(mapDeletedItem);
    },
    remove(id) {
      return Number(deleteStmt.run(id).changes) > 0;
    },
  };
  return repo;
}
