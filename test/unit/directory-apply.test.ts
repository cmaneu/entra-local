import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory, deterministicChildId } from '../../src/config/directoryFile.js';
import {
  applyDirectory,
  assertTenantMatches,
  DirectoryConflictError,
} from '../../src/store/directory.js';
import { buildTestStore, type TestStore } from '../helpers/buildTestStore.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

const U1 = 'aaaaaaaa-1111-0000-0000-000000000001';
const U2 = 'aaaaaaaa-1111-0000-0000-000000000002';
const G1 = 'bbbbbbbb-1111-0000-0000-000000000001';
const API = 'cccccccc-1111-0000-0000-000000000001';
const DAEMON = 'cccccccc-1111-0000-0000-000000000002';

let t: TestStore;
afterEach(() => t?.close());

const opts = { tenantId: TEST_TENANT_ID, issuer: `http://localhost/${TEST_TENANT_ID}/v2.0` };

function dirOf(overrides: Record<string, unknown> = {}) {
  return parseDirectory(
    {
      version: 1,
      tenant: { displayName: 'Test Tenant' },
      users: [
        {
          id: U1,
          userPrincipalName: 'ada@x.dev',
          mail: 'ada@x.dev',
          displayName: 'Ada',
          password: 'Pw-1',
        },
        { id: U2, userPrincipalName: 'grace@x.dev', displayName: 'Grace', password: 'Pw-2' },
      ],
      groups: [{ id: G1, displayName: 'Ops', members: [U1, U2] }],
      apps: [
        {
          appId: API,
          displayName: 'API',
          appIdUri: 'api://api',
          scopes: [{ value: 'access_as_user' }, { value: 'other' }],
          appRoles: [{ value: 'Run', displayName: 'Run', allowedMemberTypes: ['Application'] }],
          redirectUris: [
            { uri: 'http://localhost:1', type: 'spa' },
            { uri: 'myapp://auth', type: 'native' },
          ],
          optionalClaims: { accessToken: [{ name: 'email' }] },
        },
        {
          appId: DAEMON,
          displayName: 'Daemon',
          isConfidential: true,
          secrets: [{ displayName: 'dev', value: 'daemon-secret' }],
        },
      ],
      ...overrides,
    },
    'test.json',
  );
}

function ensureTenant(): void {
  t.store.tenants.upsert({ id: TEST_TENANT_ID, displayName: 'Pre-existing', issuer: opts.issuer });
}

function apply(dir = dirOf()) {
  return applyDirectory(t.db, () => t.now, t.store, dir, opts);
}

function tracked(kind: string): string[] {
  return (
    t.db.prepare('SELECT id FROM directory_applied WHERE kind = ? ORDER BY id').all(kind) as {
      id: string;
    }[]
  ).map((r) => r.id);
}

function hashOf(table: 'users' | 'app_secrets', id: string): string {
  return (
    t.db
      .prepare(
        `SELECT ${table === 'users' ? 'password_hash' : 'secret_hash'} AS h FROM ${table} WHERE id = ?`,
      )
      .get(id) as {
      h: string;
    }
  ).h;
}

describe('applyDirectory - create', () => {
  it('creates the tenant, users, groups and apps with declared ids and children', () => {
    t = buildTestStore();
    const r = apply();
    expect(r.users.created).toBe(2);
    expect(r.groups.created).toBe(1);
    expect(r.apps.created).toBe(2);

    expect(t.store.tenants.get(TEST_TENANT_ID)?.displayName).toBe('Test Tenant');
    expect(t.store.users.getById(U1)).toMatchObject({
      userPrincipalName: 'ada@x.dev',
      mail: 'ada@x.dev',
      hasPassword: true,
      accountEnabled: true,
    });
    expect(t.store.users.verifyPassword(U1, 'Pw-1')).toBe(true);
    expect(
      t.store.groups
        .listMembers(G1)
        .map((u) => u.id)
        .sort(),
    ).toEqual([U1, U2]);

    const api = t.store.apps.getByAppId(API)!;
    expect(api.appIdUri).toBe('api://api');
    expect(api.optionalClaims.accessToken).toEqual([{ name: 'email' }]);
    expect(t.store.apps.listScopes(API).map((s) => s.id)).toContain(
      deterministicChildId(API, 'scope', 'access_as_user'),
    );
    expect(t.store.apps.listRoles(API)[0]).toMatchObject({
      id: deterministicChildId(API, 'role', 'Run'),
      allowedMemberTypes: 'Application',
    });
    expect(t.store.apps.listRedirectUris(API).map((u) => u.uri)).toEqual([
      'http://localhost:1',
      'myapp://auth',
    ]);
    expect(t.store.apps.verifySecret(DAEMON, 'daemon-secret')).toBe(true);
    expect(t.store.apps.listSecrets(DAEMON)[0]!.id).toBe(
      deterministicChildId(DAEMON, 'secret', 'dev'),
    );

    expect(tracked('user')).toEqual([U1, U2]);
    expect(tracked('group')).toEqual([G1]);
    expect(tracked('app')).toEqual([API, DAEMON]);
  });

  it('is idempotent: a second apply changes nothing, including credential hashes', () => {
    t = buildTestStore();
    apply();
    const before = {
      pw: hashOf('users', U1),
      secret: hashOf('app_secrets', deterministicChildId(DAEMON, 'secret', 'dev')),
      users: t.store.users.count(),
      apps: t.store.apps.count(),
    };
    const r = apply();
    for (const k of ['users', 'groups', 'apps'] as const) {
      expect(r[k]).toEqual({ created: 0, updated: 0, adopted: 0, pruned: 0 });
    }
    expect(hashOf('users', U1)).toBe(before.pw);
    expect(hashOf('app_secrets', deterministicChildId(DAEMON, 'secret', 'dev'))).toBe(
      before.secret,
    );
    expect(t.store.users.count()).toBe(before.users);
    expect(t.store.apps.count()).toBe(before.apps);
  });

  it('warns and skips a secret with no value and nothing to keep', () => {
    t = buildTestStore();
    const dir = dirOf({
      apps: [
        {
          appId: DAEMON,
          displayName: 'Daemon',
          isConfidential: true,
          secrets: [{ displayName: 'dev' }],
        },
      ],
    });
    const r = apply(dir);
    expect(r.warnings.join('\n')).toContain('no value');
    expect(t.store.apps.listSecrets(DAEMON)).toEqual([]);
  });
});

describe('applyDirectory - identity uniqueness with the default issuer', () => {
  const two = (first: Record<string, unknown>, second: Record<string, unknown>) =>
    parseDirectory({
      version: 1,
      users: [
        {
          id: U1,
          userPrincipalName: 'ada@x.dev',
          displayName: 'Ada',
          identities: [{ signInType: 'userName', ...first }],
        },
        {
          id: U2,
          userPrincipalName: 'grace@x.dev',
          displayName: 'Grace',
          identities: [{ signInType: 'userName', ...second }],
        },
      ],
    });

  it('fails with DirectoryConflictError when a default-issuer identity equals an explicit one', () => {
    t = buildTestStore();
    // Parse cannot tell (no tenant.domain / tenant.id in the file); the configured tenant id decides.
    const dir = two(
      { issuerAssignedId: 'ada' },
      { issuer: `${TEST_TENANT_ID}.onmicrosoft.com`, issuerAssignedId: 'ADA' },
    );
    expect(() => applyDirectory(t.db, () => 1, t.store, dir, opts)).toThrow(DirectoryConflictError);
    // Atomic: nothing was applied.
    expect(t.store.users.count()).toBe(0);
  });

  it('fails with DirectoryConflictError when one user declares the same identity twice', () => {
    t = buildTestStore();
    const dir = parseDirectory({
      version: 1,
      users: [
        {
          id: U1,
          userPrincipalName: 'ada@x.dev',
          displayName: 'Ada',
          identities: [
            { signInType: 'userName', issuerAssignedId: 'ada' },
            {
              signInType: 'userName',
              issuer: `${TEST_TENANT_ID}.onmicrosoft.com`,
              issuerAssignedId: 'ADA',
            },
          ],
        },
      ],
    });
    expect(() => applyDirectory(t.db, () => 1, t.store, dir, opts)).toThrow(DirectoryConflictError);
    expect(t.store.users.count()).toBe(0);
    expect(t.store.users.listIdentities(U1)).toEqual([]);
  });

  it('applies when the issuers really differ', () => {
    t = buildTestStore();
    const dir = two({ issuerAssignedId: 'ada' }, { issuer: 'other.dev', issuerAssignedId: 'ada' });
    applyDirectory(t.db, () => 1, t.store, dir, opts);
    expect(t.store.users.listIdentities(U1)[0]!.issuer).toBe(`${TEST_TENANT_ID}.onmicrosoft.com`);
    expect(t.store.users.listIdentities(U2)[0]!.issuer).toBe('other.dev');
  });
});

describe('applyDirectory - update semantics', () => {
  it('keeps the password / secret hash when value is omitted and overwrites when present', () => {
    t = buildTestStore();
    apply();
    const pw = hashOf('users', U1);
    const secretId = deterministicChildId(DAEMON, 'secret', 'dev');
    const secret = hashOf('app_secrets', secretId);

    // Omitted values keep the hash even though other fields change.
    apply(
      dirOf({
        users: [
          { id: U1, userPrincipalName: 'ada@x.dev', displayName: 'Ada Renamed' },
          { id: U2, userPrincipalName: 'grace@x.dev', displayName: 'Grace' },
        ],
        apps: [
          {
            appId: DAEMON,
            displayName: 'Daemon',
            isConfidential: true,
            secrets: [{ displayName: 'dev' }],
          },
        ],
      }),
    );
    expect(t.store.users.getById(U1)!.displayName).toBe('Ada Renamed');
    expect(hashOf('users', U1)).toBe(pw);
    expect(hashOf('app_secrets', secretId)).toBe(secret);
    expect(t.store.users.verifyPassword(U1, 'Pw-1')).toBe(true);
    expect(t.store.apps.verifySecret(DAEMON, 'daemon-secret')).toBe(true);

    // Present values overwrite.
    apply(
      dirOf({
        users: [
          { id: U1, userPrincipalName: 'ada@x.dev', displayName: 'Ada', password: 'New-Pw' },
          { id: U2, userPrincipalName: 'grace@x.dev', displayName: 'Grace', password: 'Pw-2' },
        ],
        apps: [
          {
            appId: DAEMON,
            displayName: 'Daemon',
            isConfidential: true,
            secrets: [{ displayName: 'dev', value: 'rotated' }],
          },
        ],
      }),
    );
    expect(t.store.users.verifyPassword(U1, 'New-Pw')).toBe(true);
    expect(t.store.users.verifyPassword(U1, 'Pw-1')).toBe(false);
    expect(t.store.apps.verifySecret(DAEMON, 'rotated')).toBe(true);
    expect(t.store.apps.verifySecret(DAEMON, 'daemon-secret')).toBe(false);
  });

  it('reconciles child collections to exactly the file', () => {
    t = buildTestStore();
    apply();
    // A portal-added scope / redirect URI / group member on declared entities.
    t.store.apps.addScope(API, { value: 'portal_added' });
    t.store.apps.addRedirectUri(API, 'http://portal-added', 'web');
    t.store.apps.addSecret(API, { displayName: 'portal', plaintext: 'x' });
    const portalUser = t.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'portal@x.dev',
      displayName: 'Portal',
    });
    t.store.groups.addMember(G1, portalUser.id);

    // File now drops a scope, the role and a redirect URI, flips a redirect type, shrinks the group.
    const r = apply(
      dirOf({
        groups: [{ id: G1, displayName: 'Ops', members: [U1] }],
        apps: [
          {
            appId: API,
            displayName: 'API v2',
            appIdUri: 'api://api',
            scopes: [{ value: 'access_as_user', isEnabled: false }],
            redirectUris: [{ uri: 'myapp://auth', type: 'web' }],
          },
        ],
      }),
    );
    expect(r.apps.updated).toBe(1);
    expect(r.groups.updated).toBe(1);
    expect(t.store.apps.getByAppId(API)!.displayName).toBe('API v2');
    expect(t.store.apps.listScopes(API).map((s) => [s.value, s.isEnabled])).toEqual([
      ['access_as_user', false],
    ]);
    expect(t.store.apps.listRoles(API)).toEqual([]);
    expect(t.store.apps.listSecrets(API)).toEqual([]);
    expect(t.store.apps.listRedirectUris(API).map((u) => [u.uri, u.type])).toEqual([
      ['myapp://auth', 'web'],
    ]);
    expect(t.store.groups.listMembers(G1).map((u) => u.id)).toEqual([U1]);
    // The portal-created user itself is untouched.
    expect(t.store.users.getById(portalUser.id)).toBeDefined();
  });

  it('re-keys a scope whose explicit id changed', () => {
    t = buildTestStore();
    apply();
    const newId = 'dddddddd-0000-0000-0000-0000000000aa';
    apply(
      dirOf({
        apps: [
          {
            appId: API,
            displayName: 'API',
            appIdUri: 'api://api',
            scopes: [{ id: newId, value: 'access_as_user' }],
          },
        ],
      }),
    );
    expect(t.store.apps.listScopes(API).map((s) => s.id)).toEqual([newId]);
  });
});

describe('applyDirectory - prune', () => {
  it('prunes tracked entities removed from the file, with their dependents', () => {
    t = buildTestStore();
    apply();
    t.store.sessions.create({ userId: U2, expiresAt: t.now + 1000 });
    t.store.refreshTokens.insert({
      token: 'rt-user',
      appId: DAEMON,
      userId: U2,
      scopes: 'openid',
      expiresAt: t.now + 1000,
    });
    t.store.authCodes.insert({
      code: 'code-1',
      appId: API,
      userId: U2,
      redirectUri: 'myapp://auth',
      scopes: 'openid',
      expiresAt: t.now + 1000,
    });

    const r = apply(
      dirOf({
        users: [{ id: U1, userPrincipalName: 'ada@x.dev', displayName: 'Ada', password: 'Pw-1' }],
        groups: [],
        apps: [
          {
            appId: API,
            displayName: 'API',
            appIdUri: 'api://api',
            scopes: [{ value: 'access_as_user' }],
          },
        ],
      }),
    );
    expect(r.users.pruned).toBe(1);
    expect(r.groups.pruned).toBe(1);
    expect(r.apps.pruned).toBe(1);
    expect(t.store.users.getById(U2)).toBeUndefined();
    expect(t.store.groups.getById(G1)).toBeUndefined();
    expect(t.store.apps.getByAppId(DAEMON)).toBeUndefined();
    expect(t.store.apps.listSecrets(DAEMON)).toEqual([]);
    const count = (table: string): number =>
      (t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(count('sessions')).toBe(0);
    expect(count('refresh_tokens')).toBe(0);
    expect(count('authorization_codes')).toBe(0);
    expect(count('group_members')).toBe(0);
    expect(tracked('user')).toEqual([U1]);
    expect(tracked('group')).toEqual([]);
    expect(tracked('app')).toEqual([API]);
  });

  it('never prunes entities that were not applied from the file', () => {
    t = buildTestStore();
    apply();
    const portalUser = t.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'signedup@x.dev',
      displayName: 'Signed up',
    });
    const portalApp = t.store.apps.create({ tenantId: TEST_TENANT_ID, displayName: 'Portal app' });
    const portalGroup = t.store.groups.create({ tenantId: TEST_TENANT_ID, displayName: 'Portal' });

    const r = apply(dirOf({ users: [], groups: [], apps: [] }));
    expect(r.users.pruned).toBe(2);
    expect(r.apps.pruned).toBe(2);
    expect(t.store.users.getById(portalUser.id)).toBeDefined();
    expect(t.store.apps.getByAppId(portalApp.appId)).toBeDefined();
    expect(t.store.groups.getById(portalGroup.id)).toBeDefined();
  });

  it('lets a tracked user get a new id for the same UPN (prune then create)', () => {
    t = buildTestStore();
    apply();
    const newId = 'aaaaaaaa-1111-0000-0000-0000000000ff';
    const r = apply(
      dirOf({
        users: [
          { id: newId, userPrincipalName: 'ada@x.dev', displayName: 'Ada' },
          { id: U2, userPrincipalName: 'grace@x.dev', displayName: 'Grace' },
        ],
        groups: [],
      }),
    );
    expect(r.users.pruned).toBe(1);
    expect(r.users.created).toBe(1);
    expect(t.store.users.getById(U1)).toBeUndefined();
    expect(t.store.users.getByUpn('ada@x.dev')!.id).toBe(newId);
  });
});

describe('applyDirectory - adoption and conflicts', () => {
  it('adopts a non-file row with the declared id, then tracks and prunes it later', () => {
    t = buildTestStore();
    t.store.seed();
    t.store.users.create({
      id: U1,
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'old-ada@x.dev',
      displayName: 'Old Ada',
    });
    t.store.apps.create({
      appId: API,
      tenantId: TEST_TENANT_ID,
      displayName: 'Portal-made API',
      appIdUri: 'api://api',
    });

    const r = apply();
    expect(r.users.adopted).toBe(1);
    expect(r.apps.adopted).toBe(1);
    expect(t.store.users.getById(U1)).toMatchObject({
      userPrincipalName: 'ada@x.dev',
      displayName: 'Ada',
    });
    expect(t.store.apps.getByAppId(API)!.displayName).toBe('API');
    expect(tracked('user')).toContain(U1);
    // Built-in seed entities are not tracked and survive.
    expect(t.store.users.getByUpn('alice@entralocal.dev')).toBeDefined();

    const r2 = apply(dirOf({ users: [], groups: [], apps: [] }));
    expect(r2.users.pruned).toBe(2);
    expect(t.store.users.getById(U1)).toBeUndefined();
  });

  it('replaces a non-file user that only matches the UPN, with its dependents', () => {
    t = buildTestStore();
    ensureTenant();
    const portal = t.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'ADA@x.dev',
      displayName: 'Signed-up Ada',
    });
    t.store.groups.create({ id: G1, tenantId: TEST_TENANT_ID, displayName: 'Old Ops' });
    t.store.groups.addMember(G1, portal.id);
    t.store.sessions.create({ userId: portal.id, expiresAt: t.now + 1000 });
    t.store.refreshTokens.insert({
      token: 'rt-portal',
      appId: t.store.apps.create({ tenantId: TEST_TENANT_ID, displayName: 'Other' }).appId,
      userId: portal.id,
      scopes: 'openid',
      expiresAt: t.now + 1000,
    });

    const r = apply();
    expect(r.replaced).toEqual([{ kind: 'user', key: 'ada@x.dev', oldId: portal.id, newId: U1 }]);
    expect(t.store.users.getById(portal.id)).toBeUndefined();
    expect(t.store.users.getByUpn('ada@x.dev')!.id).toBe(U1);
    expect(tracked('user')).toContain(U1);
    const count = (table: string): number =>
      (t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(count('sessions')).toBe(0);
    expect(count('refresh_tokens')).toBe(0);
    // The file's group now has exactly the file's members.
    expect(
      t.store.groups
        .listMembers(G1)
        .map((u) => u.id)
        .sort(),
    ).toEqual([U1, U2]);
  });

  it('replaces a non-file app that only matches the appIdUri, with its children', () => {
    t = buildTestStore();
    ensureTenant();
    const other = t.store.apps.create({
      tenantId: TEST_TENANT_ID,
      displayName: 'Portal API',
      appIdUri: 'api://api',
    });
    t.store.apps.addScope(other.appId, { value: 'legacy' });
    t.store.apps.addRedirectUri(other.appId, 'http://legacy', 'web');

    const r = apply();
    expect(r.replaced).toEqual([{ kind: 'app', key: 'api://api', oldId: other.appId, newId: API }]);
    expect(t.store.apps.getByAppId(other.appId)).toBeUndefined();
    expect(t.store.apps.listScopes(other.appId)).toEqual([]);
    expect(t.store.apps.getByAppIdUri('api://api')!.appId).toBe(API);
    expect(tracked('app')).toContain(API);
  });

  it('replaces every case-variant row that holds the natural key', () => {
    t = buildTestStore();
    ensureTenant();
    const mk = (upn: string) =>
      t.store.users.create({ tenantId: TEST_TENANT_ID, userPrincipalName: upn, displayName: upn });
    const u1 = mk('Ada@x.dev');
    const u2 = mk('ADA@X.DEV');
    const a1 = t.store.apps.create({
      tenantId: TEST_TENANT_ID,
      displayName: 'a1',
      appIdUri: 'api://API',
    });
    const a2 = t.store.apps.create({
      tenantId: TEST_TENANT_ID,
      displayName: 'a2',
      appIdUri: 'Api://Api',
    });

    const r = apply();
    expect(r.replaced.map((x) => x.oldId).sort()).toEqual(
      [u1.id, u2.id, a1.appId, a2.appId].sort(),
    );
    expect(t.store.users.getById(u1.id)).toBeUndefined();
    expect(t.store.users.getById(u2.id)).toBeUndefined();
    expect(t.store.apps.getByAppId(a1.appId)).toBeUndefined();
    expect(t.store.apps.getByAppId(a2.appId)).toBeUndefined();
    expect(t.store.users.getByUpn('ada@x.dev')!.id).toBe(U1);
  });

  it('lets natural keys move between declared entities in one apply', () => {
    t = buildTestStore();
    apply();
    // Swap the UPNs of the two users and the appIdUri of two apps.
    const swapped = dirOf({
      users: [
        { id: U1, userPrincipalName: 'grace@x.dev', displayName: 'Ada' },
        { id: U2, userPrincipalName: 'ada@x.dev', displayName: 'Grace' },
      ],
      apps: [
        { appId: API, displayName: 'API', appIdUri: 'api://daemon' },
        { appId: DAEMON, displayName: 'Daemon', isConfidential: true, appIdUri: 'api://api' },
      ],
    });
    const r = apply(swapped);
    expect(r.replaced).toEqual([]);
    expect(r.users.pruned + r.apps.pruned).toBe(0);
    expect(t.store.users.getById(U1)!.userPrincipalName).toBe('grace@x.dev');
    expect(t.store.users.getById(U2)!.userPrincipalName).toBe('ada@x.dev');
    expect(t.store.apps.getByAppId(API)!.appIdUri).toBe('api://daemon');
    expect(t.store.apps.getByAppId(DAEMON)!.appIdUri).toBe('api://api');
  });

  it('moves a scope id between declared apps in one apply', () => {
    t = buildTestStore();
    const sid = 'dddddddd-0000-0000-0000-0000000000bb';
    const withScope = (owner: string) =>
      dirOf({
        apps: [
          {
            appId: API,
            displayName: 'API',
            appIdUri: 'api://api',
            scopes: owner === API ? [{ id: sid, value: 's' }] : [],
          },
          {
            appId: DAEMON,
            displayName: 'Daemon',
            appIdUri: 'api://daemon',
            scopes: owner === DAEMON ? [{ id: sid, value: 's' }] : [],
          },
        ],
      });
    apply(withScope(API));
    apply(withScope(DAEMON));
    expect(t.store.apps.listScopes(API)).toEqual([]);
    expect(t.store.apps.listScopes(DAEMON).map((x) => x.id)).toEqual([sid]);
  });

  it('fails with a DirectoryConflictError (not a SQLite error) on a child id held by another app', () => {
    t = buildTestStore();
    ensureTenant();
    const other = t.store.apps.create({ tenantId: TEST_TENANT_ID, displayName: 'Portal' });
    const sid = 'dddddddd-0000-0000-0000-0000000000cc';
    t.store.apps.addScope(other.appId, { id: sid, value: 'taken' });
    const dir = dirOf({
      apps: [
        {
          appId: API,
          displayName: 'API',
          appIdUri: 'api://api',
          scopes: [{ id: sid, value: 's' }],
        },
      ],
    });
    expect(() => apply(dir)).toThrow(DirectoryConflictError);
    expect(() => apply(dir)).toThrow(new RegExp(other.appId));
    expect(t.store.apps.getByAppId(API)).toBeUndefined();
  });

  it('deletes device codes of pruned users and apps', () => {
    t = buildTestStore();
    apply();
    const insertCode = (hash: string, userCode: string, appId: string) =>
      t.store.deviceCodes.insert({
        deviceCode: hash,
        userCode,
        appId,
        scopes: 'openid',
        interval: 5,
        expiresAt: t.now + 1000,
      });
    insertCode('dc-app', 'AAAA-AAAA', DAEMON);
    insertCode('dc-user', 'BBBB-BBBB', API);
    t.store.deviceCodes.approve('BBBB-BBBB', U2);

    const r = apply(
      dirOf({
        users: [{ id: U1, userPrincipalName: 'ada@x.dev', displayName: 'Ada' }],
        groups: [],
        apps: [{ appId: API, displayName: 'API', appIdUri: 'api://api' }],
      }),
    );
    expect(r.users.pruned).toBe(1);
    expect(r.apps.pruned).toBe(1);
    const n = (t.db.prepare('SELECT COUNT(*) AS n FROM device_codes').get() as { n: number }).n;
    expect(n).toBe(0);
  });
});

describe('tenant id case', () => {
  it('rejects a spelling that differs only in case from the persisted tenant', () => {
    t = buildTestStore();
    const stored = 'ABCDEF01-aaaa-4bbb-8ccc-0123456789AB';
    t.store.tenants.upsert({ id: stored, displayName: 'Old', issuer: opts.issuer });
    const run = (tenantId: string) =>
      applyDirectory(t.db, () => t.now, t.store, dirOf(), { ...opts, tenantId });
    expect(() => run(stored.toLowerCase())).toThrow(/differ only in case/);
    expect(() => run(stored)).not.toThrow();
    expect(t.store.tenants.count()).toBe(1);
    expect(t.store.users.getById(U1)!.tenantId).toBe(stored);
  });
});

describe('assertTenantMatches', () => {
  it('passes on an empty DB and a matching tenant, fails on a different tenant', () => {
    t = buildTestStore();
    expect(() => assertTenantMatches(t.db, TEST_TENANT_ID, 'f.json')).not.toThrow();
    apply();
    expect(() => assertTenantMatches(t.db, TEST_TENANT_ID.toUpperCase(), 'f.json')).not.toThrow();
    const other = '22222222-2222-2222-2222-222222222222';
    expect(() => assertTenantMatches(t.db, other, 'f.json')).toThrow(DirectoryConflictError);
    expect(() => assertTenantMatches(t.db, other, 'f.json')).toThrow(/TENANT_ID/);
    expect(() =>
      applyDirectory(t.db, () => t.now, t.store, dirOf(), { ...opts, tenantId: other }),
    ).toThrow(DirectoryConflictError);
  });
});
