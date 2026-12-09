import { randomUUID } from 'node:crypto';
import type { Database } from '../db.js';
import { transaction } from '../db.js';
import { hashPassword, verifyPassword } from '../hashing.js';
import {
  SIGN_IN_TYPES,
  isSignInType,
  type CustomAttributeValue,
  type NewUser,
  type SignInType,
  type User,
  type UserIdentity,
  type UserUpdate,
} from '../types.js';
import type { Clock, Row } from '../util.js';
import { asBool, escapeLike, fromBool, optStr, reqNum, reqStr } from '../util.js';

/** Parse the `custom_attributes` JSON column; malformed or non-object content reads as empty. */
function parseCustomAttributes(raw: string | null): Record<string, CustomAttributeValue> {
  if (raw == null || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, CustomAttributeValue>;
    }
  } catch {
    /* fall through */
  }
  return {};
}

/** Serialize attribute values; no values is stored as `NULL`. */
function serializeCustomAttributes(
  values: Record<string, CustomAttributeValue> | undefined,
): string | null {
  return values !== undefined && Object.keys(values).length > 0 ? JSON.stringify(values) : null;
}

function mapIdentity(row: Row): UserIdentity {
  return {
    signInType: reqStr(row, 'sign_in_type') as SignInType,
    issuer: reqStr(row, 'issuer'),
    issuerAssignedId: reqStr(row, 'issuer_assigned_id'),
  };
}

/** Map a `users` row (also used by the groups repository for member lists). */
export function mapUser(row: Row): User {
  return {
    id: reqStr(row, 'id'),
    tenantId: reqStr(row, 'tenant_id'),
    userPrincipalName: reqStr(row, 'user_principal_name'),
    displayName: reqStr(row, 'display_name'),
    givenName: optStr(row, 'given_name'),
    surname: optStr(row, 'surname'),
    mail: optStr(row, 'mail'),
    accountEnabled: asBool(row, 'account_enabled'),
    hasPassword: row.password_hash != null,
    customAttributes: parseCustomAttributes(optStr(row, 'custom_attributes')),
    createdAt: reqNum(row, 'created_at'),
  };
}

export interface ListOptions {
  skip?: number;
  top?: number;
  /** Case-insensitive substring filter (resource-specific columns). */
  search?: string;
}

export interface UsersRepository {
  getById(id: string): User | undefined;
  getByUpn(upn: string): User | undefined;
  /**
   * Resolve a user by sign-in name: the user principal name first (case-insensitive; an exact-case
   * match wins over a case variant), then a local sign-in identity (`emailAddress` or `userName`;
   * a `federated` subject never matches) compared case-insensitively.
   */
  findBySignInName(name: string): User | undefined;
  /** A user whose UPN or `mail` equals `email`, case-insensitively (sign-up duplicate check). */
  findByEmail(email: string): User | undefined;
  /** The user holding the identity `(issuer, issuerAssignedId)` (case-insensitive), if any. */
  findByIdentity(issuer: string, issuerAssignedId: string): User | undefined;
  listIdentities(userId: string): UserIdentity[];
  /**
   * Make the user's identities exactly `identities`. A `(issuer, issuerAssignedId)` held by another
   * user raises a SQLite UNIQUE error (nothing is changed: the call is atomic).
   */
  replaceIdentities(userId: string, identities: readonly UserIdentity[]): void;
  list(options?: ListOptions): User[];
  count(options?: ListOptions): number;
  create(input: NewUser): User;
  update(id: string, patch: UserUpdate): User | undefined;
  delete(id: string): boolean;
  verifyPassword(id: string, plaintext: string): boolean;
}

export function createUsersRepository(db: Database, clock: Clock): UsersRepository {
  const selectById = db.prepare('SELECT * FROM users WHERE id = ?');
  const selectByUpn = db.prepare('SELECT * FROM users WHERE user_principal_name = ?');
  const selectList = db.prepare('SELECT * FROM users ORDER BY created_at, id LIMIT ? OFFSET ?');
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM users');
  const insertStmt = db.prepare(
    `INSERT INTO users
       (id, tenant_id, user_principal_name, display_name, given_name, surname, mail,
        password_hash, account_enabled, custom_attributes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectHash = db.prepare('SELECT password_hash FROM users WHERE id = ?');
  const deleteStmt = db.prepare('DELETE FROM users WHERE id = ?');
  const selectIdentities = db.prepare(
    'SELECT sign_in_type, issuer, issuer_assigned_id FROM user_identities WHERE user_id = ? ORDER BY rowid',
  );
  const selectByUpnNoCase = db.prepare(
    `SELECT * FROM users WHERE user_principal_name = ? COLLATE NOCASE
      ORDER BY (user_principal_name = ?) DESC, created_at, id LIMIT 1`,
  );
  const selectByEmail = db.prepare(
    `SELECT * FROM users WHERE lower(user_principal_name) = lower(?) OR lower(mail) = lower(?)
      ORDER BY created_at, id LIMIT 1`,
  );
  const selectByIdentity = db.prepare(
    `SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id
      WHERE i.issuer_assigned_id = ? AND i.sign_in_type IN ('emailAddress', 'userName')
      ORDER BY u.created_at, u.id LIMIT 1`,
  );
  const selectByExactIdentity = db.prepare(
    `SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id
      WHERE i.issuer = ? AND i.issuer_assigned_id = ?`,
  );
  const deleteIdentities = db.prepare('DELETE FROM user_identities WHERE user_id = ?');
  const insertIdentity = db.prepare(
    'INSERT INTO user_identities (user_id, sign_in_type, issuer, issuer_assigned_id) VALUES (?, ?, ?, ?)',
  );

  const repo: UsersRepository = {
    getById(id) {
      const row = selectById.get(id) as Row | undefined;
      return row ? mapUser(row) : undefined;
    },
    getByUpn(upn) {
      const row = selectByUpn.get(upn) as Row | undefined;
      return row ? mapUser(row) : undefined;
    },
    findBySignInName(name) {
      const upn = selectByUpnNoCase.get(name, name) as Row | undefined;
      if (upn) return mapUser(upn);
      const row = selectByIdentity.get(name) as Row | undefined;
      return row ? mapUser(row) : undefined;
    },
    findByEmail(email) {
      const row = selectByEmail.get(email, email) as Row | undefined;
      return row ? mapUser(row) : undefined;
    },
    findByIdentity(issuer, issuerAssignedId) {
      const row = selectByExactIdentity.get(issuer, issuerAssignedId) as Row | undefined;
      return row ? mapUser(row) : undefined;
    },
    listIdentities(userId) {
      return (selectIdentities.all(userId) as Row[]).map(mapIdentity);
    },
    replaceIdentities(userId, identities) {
      for (const i of identities) {
        if (!isSignInType(i.signInType)) {
          throw new Error(
            `Unsupported sign-in type "${String(i.signInType)}" (allowed: ${SIGN_IN_TYPES.join(', ')})`,
          );
        }
      }
      transaction(db, () => {
        deleteIdentities.run(userId);
        for (const i of identities) {
          insertIdentity.run(userId, i.signInType, i.issuer, i.issuerAssignedId);
        }
      });
    },
    list(options) {
      const top = options?.top ?? 100;
      const skip = options?.skip ?? 0;
      const search = options?.search?.trim();
      if (search) {
        const like = `%${escapeLike(search)}%`;
        return (
          db
            .prepare(
              `SELECT * FROM users
                WHERE user_principal_name LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'
                ORDER BY created_at, id LIMIT ? OFFSET ?`,
            )
            .all(like, like, top, skip) as Row[]
        ).map(mapUser);
      }
      return (selectList.all(top, skip) as Row[]).map(mapUser);
    },
    count(options) {
      const search = options?.search?.trim();
      if (search) {
        const like = `%${escapeLike(search)}%`;
        const row = db
          .prepare(
            `SELECT COUNT(*) AS n FROM users
              WHERE user_principal_name LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'`,
          )
          .get(like, like) as Row;
        return reqNum(row, 'n');
      }
      return reqNum(countStmt.get() as Row, 'n');
    },
    create(input) {
      const id = input.id ?? randomUUID();
      const passwordHash =
        input.passwordHash ??
        (input.password != null && input.password !== '' ? hashPassword(input.password) : null);
      insertStmt.run(
        id,
        input.tenantId,
        input.userPrincipalName,
        input.displayName,
        input.givenName ?? null,
        input.surname ?? null,
        input.mail ?? null,
        passwordHash,
        fromBool(input.accountEnabled ?? true),
        serializeCustomAttributes(input.customAttributes),
        clock(),
      );
      return repo.getById(id) as User;
    },
    update(id, patch) {
      const existing = repo.getById(id);
      if (!existing) return undefined;

      const sets: string[] = [];
      const values: (string | number | null)[] = [];
      const set = (column: string, value: string | number | null): void => {
        sets.push(`${column} = ?`);
        values.push(value);
      };

      if (patch.userPrincipalName !== undefined)
        set('user_principal_name', patch.userPrincipalName);
      if (patch.displayName !== undefined) set('display_name', patch.displayName);
      if (patch.givenName !== undefined) set('given_name', patch.givenName);
      if (patch.surname !== undefined) set('surname', patch.surname);
      if (patch.mail !== undefined) set('mail', patch.mail);
      if (patch.accountEnabled !== undefined)
        set('account_enabled', fromBool(patch.accountEnabled));
      if (patch.customAttributes !== undefined) {
        set('custom_attributes', serializeCustomAttributes(patch.customAttributes));
      }
      if (patch.password !== undefined) {
        set('password_hash', patch.password ? hashPassword(patch.password) : null);
      }

      if (sets.length > 0) {
        db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      }
      return repo.getById(id);
    },
    delete(id) {
      return Number(deleteStmt.run(id).changes) > 0;
    },
    verifyPassword(id, plaintext) {
      const row = selectHash.get(id) as Row | undefined;
      const hash = row ? optStr(row, 'password_hash') : null;
      if (hash == null) return false;
      return verifyPassword(plaintext, hash);
    },
  };

  return repo;
}
