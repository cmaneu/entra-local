import { resolveTenantDomain, type ResolvedDirectory } from '../config/directoryFile.js';
import type { CustomAttributeValue, UserIdentity } from './types.js';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { verifySecret } from './hashing.js';
import { deleteAppCascade, deleteUserCascade } from './userDeletion.js';
import type { Repositories } from './repositories/index.js';
import type { Clock, Row } from './util.js';
import { optStr, reqStr } from './util.js';

/**
 * Apply a validated declarative directory file (spec 2026-12-05_40-external-id-directory-seed-file) to the store.
 *
 * - The file is authoritative for every entity it declares, including child collections.
 * - Entities recorded in `directory_applied` by an earlier apply but no longer declared are pruned
 *   (with their dependents). Entities never applied from the file are never touched.
 * - A row that was not applied from the file but has a declared id is adopted (updated + tracked).
 *   A row that only matches on the natural key (user UPN, app `appIdUri`) cannot be adopted — ids
 *   are token `oid`/`aud` values — and raises {@link DirectoryConflictError}.
 * - An omitted password / secret value keeps the stored hash.
 *
 * Composed here (and in `store.ts`) rather than in `seed.ts` / `reset.ts`.
 */

/** The file cannot be applied to the current database (maps to 409 on the admin routes). */
export class DirectoryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectoryConflictError';
  }
}

export interface DirectoryKindCounts {
  created: number;
  updated: number;
  adopted: number;
  pruned: number;
}

/** A non-file row removed because a declared entity claims the same natural key. */
export interface DirectoryReplacement {
  kind: 'user' | 'app';
  /** The natural key: user principal name or app `appIdUri`. */
  key: string;
  oldId: string;
  newId: string;
}

export interface DirectoryApplyResult {
  users: DirectoryKindCounts;
  groups: DirectoryKindCounts;
  apps: DirectoryKindCounts;
  /** Rows created across all kinds (used as `SeedResult.inserted`). */
  created: number;
  warnings: string[];
  /** Non-file rows replaced by declared entities with the same natural key. */
  replaced: DirectoryReplacement[];
}

export interface ApplyDirectoryOptions {
  tenantId: string;
  issuer: string;
}

type Kind = 'user' | 'group' | 'app';

/** Order-independent equality of two attribute maps. */
function sameAttributes(
  a: Record<string, CustomAttributeValue>,
  b: Record<string, CustomAttributeValue>,
): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** Order-independent, case-insensitive equality of two identity lists. */
function sameIdentities(a: readonly UserIdentity[], b: readonly UserIdentity[]): boolean {
  const key = (i: UserIdentity): string =>
    [i.signInType, i.issuer.toLowerCase(), i.issuerAssignedId.toLowerCase()].join('\u0000');
  const ka = a.map(key).sort();
  const kb = b.map(key).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

const emptyCounts = (): DirectoryKindCounts => ({ created: 0, updated: 0, adopted: 0, pruned: 0 });

/**
 * Fail when the persisted tenant row differs from the configured tenant. (Without this check
 * `tenants.getDefault()` silently returns the oldest row and issued tokens would carry the wrong
 * `tid`.) A database with no tenant row passes. Ids that differ only in case are rejected too.
 */
export function assertTenantMatches(db: Database, tenantId: string, source: string): void {
  const rows = db.prepare('SELECT id FROM tenants ORDER BY created_at, id').all() as Row[];
  if (rows.length === 0) return;
  const ids = rows.map((r) => reqStr(r, 'id'));
  if (ids.includes(tenantId)) return;
  // The configured spelling is used verbatim at runtime (issuer, tid, FKs, comparisons), so a
  // spelling that differs only in case from the persisted row would break sign-in. Refuse it.
  const sameId = ids.find((id) => id.toLowerCase() === tenantId.toLowerCase());
  if (sameId !== undefined) {
    throw new DirectoryConflictError(
      `The database tenant is spelled ${sameId} but the configured tenant is spelled ${tenantId} ` +
        `(directory file ${source}); they differ only in case, which breaks sign-in. Fix: set TENANT_ID ` +
        `(or the config tenantId) to exactly ${sameId}, or start with a new database.`,
    );
  }
  throw new DirectoryConflictError(
    `The database already belongs to tenant ${ids.join(', ')}, but the configured tenant is ` +
      `${tenantId} (directory file ${source}). Fix: set TENANT_ID / the file's tenant.id to ` +
      `${ids[0]}, or start with a new database (delete the file at DB_PATH).`,
  );
}

/** Apply `directory` in one transaction. Throws {@link DirectoryConflictError} (rolled back). */
export function applyDirectory(
  db: Database,
  clock: Clock,
  repos: Repositories,
  directory: ResolvedDirectory,
  options: ApplyDirectoryOptions,
): DirectoryApplyResult {
  return transaction(db, () => run(db, clock, repos, directory, options));
}

function run(
  db: Database,
  clock: Clock,
  repos: Repositories,
  directory: ResolvedDirectory,
  options: ApplyDirectoryOptions,
): DirectoryApplyResult {
  const now = clock();
  const src = directory.sourcePath;
  const result: DirectoryApplyResult = {
    users: emptyCounts(),
    groups: emptyCounts(),
    apps: emptyCounts(),
    created: 0,
    warnings: [...directory.warnings],
    replaced: [],
  };

  // --- tenant ----------------------------------------------------------------------------------
  assertTenantMatches(db, options.tenantId, src);
  // assertTenantMatches guarantees the configured spelling is the persisted one (or no row yet).
  const tenantId = options.tenantId;
  const tenant = repos.tenants.get(tenantId);
  if (!tenant) {
    db.prepare(
      'INSERT INTO tenants (id, display_name, issuer, created_at) VALUES (?, ?, ?, ?)',
    ).run(tenantId, directory.tenant.displayName ?? 'Entra Local', options.issuer, now);
  } else if (
    directory.tenant.displayName !== undefined &&
    directory.tenant.displayName !== tenant.displayName
  ) {
    db.prepare('UPDATE tenants SET display_name = ? WHERE id = ?').run(
      directory.tenant.displayName,
      tenant.id,
    );
  }

  // --- tracking --------------------------------------------------------------------------------
  const tracked = (kind: Kind): Set<string> =>
    new Set(
      (db.prepare('SELECT id FROM directory_applied WHERE kind = ?').all(kind) as Row[]).map((r) =>
        reqStr(r, 'id'),
      ),
    );
  const trackedUsers = tracked('user');
  const trackedGroups = tracked('group');
  const trackedApps = tracked('app');

  // --- prune (before upsert so a changed id for the same UPN / appIdUri can be re-created) ------
  const untrack = db.prepare('DELETE FROM directory_applied WHERE kind = ? AND id = ?');

  // authorization_codes / refresh_tokens / device_codes reference users and apps without
  // ON DELETE CASCADE; sessions, memberships and app children cascade.
  const deleteUserRow = (id: string): boolean => deleteUserCascade(db, repos, id);
  const deleteAppRow = (id: string): boolean => deleteAppCascade(db, repos, id);

  const declaredGroups = new Set(directory.groups.map((g) => g.id));
  for (const id of trackedGroups) {
    if (declaredGroups.has(id)) continue;
    if (repos.groups.delete(id)) result.groups.pruned++; // group_members cascade
    untrack.run('group', id);
  }
  const declaredUsers = new Set(directory.users.map((u) => u.id));
  for (const id of trackedUsers) {
    if (declaredUsers.has(id)) continue;
    if (deleteUserRow(id)) result.users.pruned++;
    untrack.run('user', id);
  }
  const declaredApps = new Set(directory.apps.map((a) => a.appId));
  for (const id of trackedApps) {
    if (declaredApps.has(id)) continue;
    if (deleteAppRow(id)) result.apps.pruned++;
    untrack.run('app', id);
  }

  const track = db.prepare(
    'INSERT INTO directory_applied (kind, id, applied_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(kind, id) DO UPDATE SET applied_at = excluded.applied_at',
  );
  const conflict = (message: string): never => {
    throw new DirectoryConflictError(`Cannot apply directory file ${src}: ${message}`);
  };

  /**
   * Natural-key clash lookup (user UPN, app appIdUri): a non-file row of another id holding a
   * declared entity's key is REPLACED (deleted with its dependents, then the declared entity is
   * created). Rows whose id the file also declares are not clashes: they are reconciled by their own
   * entry in this same apply (a key may move between two declared entities).
   */
  const userClash = (upn: string, id: string): string[] =>
    (
      db
        .prepare('SELECT id FROM users WHERE lower(user_principal_name) = lower(?) AND id != ?')
        .all(upn, id) as Row[]
    )
      .map((r) => reqStr(r, 'id'))
      .filter((other) => !declaredUsers.has(other));
  const appClash = (appIdUri: string, appId: string): string[] =>
    (
      db
        .prepare(
          'SELECT app_id FROM app_registrations WHERE lower(app_id_uri) = lower(?) AND app_id != ?',
        )
        .all(appIdUri, appId) as Row[]
    )
      .map((r) => reqStr(r, 'app_id'))
      .filter((other) => !declaredApps.has(other));
  /** A child id (scope/role/secret PK) held by another app cannot be claimed. */
  const childClash = (table: string, id: string, appId: string, what: string): void => {
    const other = db
      .prepare(`SELECT app_id FROM ${table} WHERE id = ? AND app_id != ?`)
      .get(id, appId) as Row | undefined;
    if (other) {
      conflict(
        `${what} id ${id} (app ${appId}) is already used by app ${reqStr(other, 'app_id')} in the ` +
          `database, and child ids are globally unique. Fix: give it a different id in the file (or ` +
          `omit the id), delete the other app, or reset the database (POST /admin/api/reset).`,
      );
    }
  };

  // --- free keys before claiming them (an UPN / child id may move between declared entities) ----
  for (const u of directory.users) {
    const cur = repos.users.getById(u.id);
    if (cur && cur.userPrincipalName !== u.userPrincipalName) {
      db.prepare('UPDATE users SET user_principal_name = ? WHERE id = ?').run(
        `directory-apply-tmp:${u.id}`,
        u.id,
      );
    }
  }
  // Declared users' identities are made equal to the file. Identities that change are dropped
  // here (so an identity may move between two declared users) and re-added in the users loop.
  const tenantDomain = resolveTenantDomain(directory, tenantId);
  const wantedIdentities = new Map<string, UserIdentity[]>(
    directory.users.map((u) => [
      u.id,
      u.identities.map((i) => ({
        signInType: i.signInType,
        issuer: i.issuer ?? tenantDomain,
        issuerAssignedId: i.issuerAssignedId,
      })),
    ]),
  );
  // Identities that omit the issuer may only have collided with explicit ones once the tenant
  // domain is known (parse cannot tell when neither tenant.domain nor tenant.id is in the file).
  const seenIdentities = new Map<string, string>();
  for (const [userId, list] of wantedIdentities) {
    for (const i of list) {
      const key = `${i.issuer.toLowerCase()}\u0000${i.issuerAssignedId.toLowerCase()}`;
      const other = seenIdentities.get(key);
      if (other !== undefined) {
        throw new DirectoryConflictError(
          `Cannot apply directory file ${src}: identity '${i.issuerAssignedId}' (issuer ${i.issuer}) is ` +
            (other === userId
              ? `declared twice for user ${userId}`
              : `declared for users ${other} and ${userId}`) +
            `. Fix: make the identities distinct, or set ` +
            `tenant.domain so the default issuer is explicit.`,
        );
      }
      seenIdentities.set(key, userId);
    }
  }
  const identitiesChanged = new Set<string>();
  for (const u of directory.users) {
    const wanted = wantedIdentities.get(u.id)!;
    const have = repos.users.getById(u.id) ? repos.users.listIdentities(u.id) : [];
    if (!sameIdentities(have, wanted)) {
      identitiesChanged.add(u.id);
      if (have.length > 0) repos.users.replaceIdentities(u.id, []);
    }
  }
  const staleChildren = new Set<string>(); // appIds whose children were dropped here
  for (const a of directory.apps) {
    if (!repos.apps.getByAppId(a.appId)) continue;
    const drop = (removed: boolean): void => {
      if (removed) staleChildren.add(a.appId);
    };
    const key = (id: string, value: string): string => `${id}\u0000${value}`;
    const scopes = new Set(a.scopes.map((x) => key(x.id, x.value)));
    for (const cur of repos.apps.listScopes(a.appId)) {
      if (!scopes.has(key(cur.id, cur.value))) drop(repos.apps.removeScope(a.appId, cur.id));
    }
    const roles = new Set(a.appRoles.map((x) => key(x.id, x.value)));
    for (const cur of repos.apps.listRoles(a.appId)) {
      if (!roles.has(key(cur.id, cur.value))) drop(repos.apps.removeRole(a.appId, cur.id));
    }
    const secrets = new Set(a.secrets.map((x) => x.id));
    for (const cur of repos.apps.listSecrets(a.appId)) {
      if (!secrets.has(cur.id)) drop(repos.apps.removeSecret(a.appId, cur.id));
    }
  }

  // --- users -----------------------------------------------------------------------------------
  for (const u of directory.users) {
    // Every non-file row holding the key (case variants included) is replaced.
    for (const oldId of userClash(u.userPrincipalName, u.id)) {
      deleteUserRow(oldId);
      result.replaced.push({ kind: 'user', key: u.userPrincipalName, oldId, newId: u.id });
    }

    const existing = repos.users.getById(u.id);
    let changed = false; // fields, password or identities were rewritten
    if (!existing) {
      repos.users.create({
        id: u.id,
        tenantId,
        userPrincipalName: u.userPrincipalName,
        displayName: u.displayName,
        givenName: u.givenName,
        surname: u.surname,
        mail: u.mail,
        password: u.password ?? null,
        accountEnabled: u.accountEnabled,
        customAttributes: u.customAttributes,
      });
      result.users.created++;
    } else {
      if (!trackedUsers.has(u.id)) result.users.adopted++;
      const fieldsChanged =
        existing.userPrincipalName !== u.userPrincipalName ||
        existing.displayName !== u.displayName ||
        existing.givenName !== u.givenName ||
        existing.surname !== u.surname ||
        existing.mail !== u.mail ||
        existing.accountEnabled !== u.accountEnabled ||
        !sameAttributes(existing.customAttributes, u.customAttributes);
      const passwordChanged =
        u.password !== undefined && !repos.users.verifyPassword(u.id, u.password);
      if (fieldsChanged || passwordChanged) {
        repos.users.update(u.id, {
          userPrincipalName: u.userPrincipalName,
          displayName: u.displayName,
          givenName: u.givenName,
          surname: u.surname,
          mail: u.mail,
          accountEnabled: u.accountEnabled,
          customAttributes: u.customAttributes,
          ...(passwordChanged ? { password: u.password } : {}),
        });
        changed = true;
      }
    }

    if (identitiesChanged.has(u.id)) {
      const wanted = wantedIdentities.get(u.id)!;
      // A non-file user holding a declared identity is replaced, like a natural-key (UPN) clash.
      for (const ident of wanted) {
        const holder = repos.users.findByIdentity(ident.issuer, ident.issuerAssignedId);
        if (holder && holder.id !== u.id && !declaredUsers.has(holder.id)) {
          deleteUserRow(holder.id);
          result.replaced.push({
            kind: 'user',
            key: ident.issuerAssignedId,
            oldId: holder.id,
            newId: u.id,
          });
        }
      }
      repos.users.replaceIdentities(u.id, wanted);
      changed = true;
    }
    if (existing && changed && trackedUsers.has(u.id)) result.users.updated++;
    track.run('user', u.id, now);
  }

  // --- groups ----------------------------------------------------------------------------------
  for (const g of directory.groups) {
    const existing = repos.groups.getById(g.id);
    if (!existing) {
      repos.groups.create({
        id: g.id,
        tenantId,
        displayName: g.displayName,
        description: g.description,
      });
      result.groups.created++;
    } else {
      if (!trackedGroups.has(g.id)) result.groups.adopted++;
      if (existing.displayName !== g.displayName || existing.description !== g.description) {
        repos.groups.update(g.id, { displayName: g.displayName, description: g.description });
        if (trackedGroups.has(g.id)) result.groups.updated++;
      }
    }
    // Members are reconciled to exactly the file.
    const current = repos.groups.listMembers(g.id).map((m) => m.id);
    const wanted = new Set(g.members);
    let membersChanged = false;
    for (const id of current) {
      if (!wanted.has(id)) {
        repos.groups.removeMember(g.id, id);
        membersChanged = true;
      }
    }
    const have = new Set(current);
    for (const id of g.members) {
      if (!have.has(id)) {
        repos.groups.addMember(g.id, id);
        membersChanged = true;
      }
    }
    if (membersChanged && existing && trackedGroups.has(g.id)) result.groups.updated++;
    track.run('group', g.id, now);
  }

  // --- apps ------------------------------------------------------------------------------------
  for (const a of directory.apps) {
    if (a.appIdUri !== null) {
      for (const oldId of appClash(a.appIdUri, a.appId)) {
        deleteAppRow(oldId);
        result.replaced.push({ kind: 'app', key: a.appIdUri, oldId, newId: a.appId });
      }
    }

    const existing = repos.apps.getByAppId(a.appId);
    let changed = staleChildren.has(a.appId);
    if (!existing) {
      repos.apps.create({
        appId: a.appId,
        tenantId,
        displayName: a.displayName,
        isConfidential: a.isConfidential,
        appIdUri: a.appIdUri,
        optionalClaims: a.optionalClaims,
        groupMembershipClaims: a.groupMembershipClaims,
        groupOverageLimit: a.groupOverageLimit,
        requestedAccessTokenVersion: a.requestedAccessTokenVersion,
      });
      result.apps.created++;
    } else {
      if (!trackedApps.has(a.appId)) result.apps.adopted++;
      if (
        existing.displayName !== a.displayName ||
        existing.isConfidential !== a.isConfidential ||
        existing.appIdUri !== a.appIdUri ||
        existing.groupMembershipClaims !== a.groupMembershipClaims ||
        existing.groupOverageLimit !== a.groupOverageLimit ||
        existing.requestedAccessTokenVersion !== a.requestedAccessTokenVersion ||
        JSON.stringify(existing.optionalClaims) !== JSON.stringify(a.optionalClaims)
      ) {
        repos.apps.update(a.appId, {
          displayName: a.displayName,
          isConfidential: a.isConfidential,
          appIdUri: a.appIdUri,
          optionalClaims: a.optionalClaims,
          groupMembershipClaims: a.groupMembershipClaims,
          groupOverageLimit: a.groupOverageLimit,
          requestedAccessTokenVersion: a.requestedAccessTokenVersion,
        });
        changed = true;
      }
    }

    // Redirect URIs: exactly the file.
    const wantedUris = new Map(a.redirectUris.map((r) => [r.uri, r.type]));
    for (const cur of repos.apps.listRedirectUris(a.appId)) {
      const wantedType = wantedUris.get(cur.uri);
      if (wantedType === undefined) {
        repos.apps.removeRedirectUri(a.appId, cur.uri);
        changed = true;
      } else if (wantedType !== cur.type) {
        db.prepare('UPDATE app_redirect_uris SET type = ? WHERE id = ?').run(wantedType, cur.id);
        changed = true;
      }
    }
    const haveUris = new Set(repos.apps.listRedirectUris(a.appId).map((r) => r.uri));
    for (const r of a.redirectUris) {
      if (!haveUris.has(r.uri)) {
        repos.apps.addRedirectUri(a.appId, r.uri, r.type);
        changed = true;
      }
    }

    // Scopes: stale rows were dropped above; add or update the declared ones.
    const haveScopes = new Map(repos.apps.listScopes(a.appId).map((s) => [s.id, s]));
    for (const s of a.scopes) {
      const cur = haveScopes.get(s.id);
      if (!cur) {
        childClash('app_scopes', s.id, a.appId, 'scope');
        repos.apps.addScope(a.appId, {
          id: s.id,
          value: s.value,
          adminConsentDisplayName: s.adminConsentDisplayName,
          isEnabled: s.isEnabled,
        });
        changed = true;
      } else if (
        cur.adminConsentDisplayName !== s.adminConsentDisplayName ||
        cur.isEnabled !== s.isEnabled
      ) {
        repos.apps.updateScope(a.appId, s.id, {
          adminConsentDisplayName: s.adminConsentDisplayName,
          isEnabled: s.isEnabled,
        });
        changed = true;
      }
    }

    // App roles: same as scopes.
    const haveRoles = new Map(repos.apps.listRoles(a.appId).map((r) => [r.id, r]));
    for (const r of a.appRoles) {
      const cur = haveRoles.get(r.id);
      if (!cur) {
        childClash('app_roles', r.id, a.appId, 'app role');
        repos.apps.addRole(a.appId, {
          id: r.id,
          value: r.value,
          displayName: r.displayName,
          allowedMemberTypes: r.allowedMemberTypes,
          isEnabled: r.isEnabled,
        });
        changed = true;
      } else if (
        cur.displayName !== r.displayName ||
        cur.allowedMemberTypes !== r.allowedMemberTypes ||
        cur.isEnabled !== r.isEnabled
      ) {
        repos.apps.updateRole(a.appId, r.id, {
          displayName: r.displayName,
          allowedMemberTypes: r.allowedMemberTypes,
          isEnabled: r.isEnabled,
        });
        changed = true;
      }
    }

    // Secrets: exactly the file; an omitted value keeps the stored hash.
    const haveSecrets = new Map(repos.apps.listSecrets(a.appId).map((s) => [s.id, s]));
    for (const s of a.secrets) {
      const cur = haveSecrets.get(s.id);
      if (!cur) {
        if (s.value === undefined) {
          result.warnings.push(
            `apps '${a.appId}' secret '${s.displayName}' has no value and no existing secret to keep; skipped`,
          );
          continue;
        }
        childClash('app_secrets', s.id, a.appId, 'secret');
        repos.apps.addSecret(a.appId, {
          id: s.id,
          displayName: s.displayName,
          plaintext: s.value,
          expiresAt: s.expiresAt,
        });
        changed = true;
        continue;
      }
      const hashRow = db
        .prepare('SELECT secret_hash FROM app_secrets WHERE id = ? AND app_id = ?')
        .get(s.id, a.appId) as Row;
      const valueChanged =
        s.value !== undefined && !verifySecret(s.value, optStr(hashRow, 'secret_hash') ?? '');
      if (valueChanged) {
        // Re-create under the same id so the hash and hint are rewritten by the repository.
        repos.apps.removeSecret(a.appId, s.id);
        repos.apps.addSecret(a.appId, {
          id: s.id,
          displayName: s.displayName,
          plaintext: s.value as string,
          expiresAt: s.expiresAt,
        });
        changed = true;
      } else if (cur.displayName !== s.displayName || cur.expiresAt !== s.expiresAt) {
        db.prepare('UPDATE app_secrets SET display_name = ?, expires_at = ? WHERE id = ?').run(
          s.displayName,
          s.expiresAt,
          s.id,
        );
        changed = true;
      }
    }

    if (changed && existing && trackedApps.has(a.appId)) result.apps.updated++;
    track.run('app', a.appId, now);
  }

  result.created = result.users.created + result.groups.created + result.apps.created;
  return result;
}
