import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { TEST_TENANT_ID, TMP_DIR, makeTestConfig } from '../helpers/constants.js';
import { testSigningKey } from '../helpers/signingKeyFixture.js';

/**
 * Integration tests for the declarative directory file (spec 2026-12-05_40-external-id-directory-seed-file): boot, restart with edits (prune),
 * admin seed/reset, start-up failures, and protocol flows against file-declared apps.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const JSON_HEADERS = { 'content-type': 'application/json' };

// Ids from entra-local.directory.example.json.
const ADA = 'aaaaaaaa-1111-0000-0000-000000000001';
const GRACE = 'aaaaaaaa-1111-0000-0000-000000000002';
const API = 'cccccccc-1111-0000-0000-000000000001';
const SPA = 'cccccccc-1111-0000-0000-000000000002';
const NATIVE = 'cccccccc-1111-0000-0000-000000000003';
const DAEMON = 'cccccccc-1111-0000-0000-000000000004';

const dbPaths: string[] = [];
const booted = new Set<string>();
const running: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.close();
  for (const p of dbPaths.splice(0)) {
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(`${p}${suffix}`, { force: true, maxRetries: 5 });
  }
});

function newDbPath(): string {
  mkdirSync(TMP_DIR, { recursive: true });
  const p = join(TMP_DIR, `${randomUUID()}.db`);
  dbPaths.push(p);
  return p;
}

type DirectoryInput = Parameters<typeof parseDirectory>[0];

/** Boot an app over `dbPath` (restart = boot again on the same path), tracking it for cleanup. */
async function boot(
  dbPath: string,
  directory?: DirectoryInput,
  overrides: Partial<Config> = {},
): Promise<FastifyInstance> {
  const config = {
    ...makeTestConfig(dbPath),
    ...(directory !== undefined
      ? {
          seedFile: 'test-directory.json',
          directory: parseDirectory(directory, 'test-directory.json'),
        }
      : {}),
    ...overrides,
  } as Config;
  // The harness signing key can only be inserted once per database (restarts reuse it).
  const first = !booted.has(dbPath);
  booted.add(dbPath);
  const app = await buildApp(config, first ? { signingKey: testSigningKey(config.tenantId) } : {});
  running.push(app);
  return app;
}

async function stop(app: FastifyInstance): Promise<void> {
  running.splice(running.indexOf(app), 1);
  await app.close();
}

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

/** A fresh, mutable copy of the shipped example directory file. */
function example(): DirectoryInput {
  return JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as DirectoryInput;
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const s256 = (v: string): string => createHash('sha256').update(v, 'ascii').digest('base64url');

/** Account-picker sign-in for `userId` against a public client; returns the authorization code. */
async function signIn(
  app: FastifyInstance,
  opts: {
    clientId: string;
    redirectUri: string;
    scope: string;
    userId: string;
    verifier: string;
    tenant?: string;
  },
): Promise<string> {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    response_type: 'code',
    redirect_uri: opts.redirectUri,
    scope: opts.scope,
    code_challenge: s256(opts.verifier),
    code_challenge_method: 'S256',
  });
  const authorizePath = `/${opts.tenant ?? T}/oauth2/v2.0/authorize`;
  const page = await app.inject({ method: 'GET', url: `${authorizePath}?${params.toString()}` });
  expect(page.statusCode).toBe(200);
  const m = /name="__el_state" value="([^"]*)"/.exec(page.body);
  if (!m) throw new Error('signed state not found');
  const signedState = m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
  const submit = await app.inject({
    method: 'POST',
    url: authorizePath,
    headers: FORM_HEADERS,
    payload: form({ __el_state: signedState, __el_user: opts.userId }),
  });
  expect(submit.statusCode).toBe(302);
  expect((submit.headers.location as string).startsWith(opts.redirectUri)).toBe(true);
  const location = new URL(submit.headers.location as string);
  return location.searchParams.get('code') ?? '';
}

async function redeem(
  app: FastifyInstance,
  opts: { clientId: string; redirectUri: string; code: string; verifier: string; tenant?: string },
) {
  return app.inject({
    method: 'POST',
    url: `/${opts.tenant ?? T}/oauth2/v2.0/token`,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'authorization_code',
      code: opts.code,
      redirect_uri: opts.redirectUri,
      client_id: opts.clientId,
      code_verifier: opts.verifier,
    }),
  });
}

describe('boot with a directory file', () => {
  it('exposes exactly the declared directory, without the built-in seed', async () => {
    const app = await boot(newDbPath(), example());
    const { store } = app;
    expect(
      store.users
        .list()
        .map((u) => u.id)
        .sort(),
    ).toEqual([ADA, GRACE]);
    expect(store.users.getByUpn('alice@entralocal.dev')).toBeUndefined();
    expect(store.apps.count()).toBe(4);
    expect(store.apps.getByAppId(SEED.appSpaId)).toBeUndefined();
    expect(store.tenants.get(T)!.displayName).toBe('Example Tenant');
    expect(store.groups.listMembers('bbbbbbbb-1111-0000-0000-000000000001')).toHaveLength(2);

    // The signing-key bootstrap works on a file-only database (tenant row exists).
    const jwks = await app.inject({ method: 'GET', url: `/${T}/discovery/v2.0/keys` });
    expect(jwks.statusCode).toBe(200);
  });

  it('also seeds the built-in directory on an empty DB when includeBuiltInSeed is true', async () => {
    const app = await boot(newDbPath(), { ...(example() as object), includeBuiltInSeed: true });
    expect(app.store.users.getByUpn('alice@entralocal.dev')).toBeDefined();
    expect(app.store.users.getById(ADA)).toBeDefined();
  });

  it('does not seed the built-in directory into an existing database', async () => {
    const dbPath = newDbPath();
    const plain = await boot(dbPath); // built-in seed, no file
    const alice = plain.store.users.getByUpn('alice@entralocal.dev');
    expect(alice).toBeDefined();
    await stop(plain);

    const app = await boot(dbPath, { ...(example() as object), includeBuiltInSeed: true });
    // Still seeded: built-in rows persist; file rows added; nothing pruned.
    expect(app.store.users.getById(alice!.id)).toBeDefined();
    expect(app.store.users.getById(ADA)).toBeDefined();
  });

  it('skips applying the file when SEED_ON_START=false', async () => {
    const app = await boot(newDbPath(), example(), { seedOnStart: false });
    expect(app.store.users.count()).toBe(0);
  });

  it('keeps behaviour unchanged without a file (built-in seed, no tracking rows)', async () => {
    const app = await boot(newDbPath());
    expect(app.store.users.getByUpn('alice@entralocal.dev')).toBeDefined();
    const n = (
      app.store.db.prepare('SELECT COUNT(*) AS n FROM directory_applied').get() as { n: number }
    ).n;
    expect(n).toBe(0);
  });
});

describe('tenant id spelling', () => {
  const MIXED = 'ABCDEF01-aaaa-4bbb-8ccc-0123456789AB';
  const override = (tenantId: string): Partial<Config> => ({
    tenantId,
    issuer: `http://localhost:8443/${tenantId}/v2.0`,
  });

  /** Sign in and redeem a token, proving the tenant row, keys and user lookups all agree. */
  async function proveIssuance(
    app: FastifyInstance,
    tenant: string,
    user: { clientId: string; redirectUri: string; userId: string },
  ): Promise<void> {
    const verifier = 'tenant-case-verifier-0123456789-0123456789-0123456789';
    const code = await signIn(app, {
      ...user,
      scope: 'openid profile',
      verifier,
      tenant,
    });
    const res = await redeem(app, { ...user, code, verifier, tenant });
    expect(res.statusCode).toBe(200);
    const claims = decodeJwt((res.json() as { id_token: string }).id_token);
    expect(claims.tid).toBe(tenant);
    expect(claims.oid).toBe(user.userId);
  }

  const builtIn = {
    clientId: SEED.appSpaId,
    redirectUri: SEED.spaRedirectUri,
    userId: SEED.userAliceId,
  };
  const fileUser = { clientId: SPA, redirectUri: 'http://localhost:5173/', userId: ADA };

  it.each([MIXED, MIXED.toLowerCase()])(
    'without SEED_FILE a database created with %s keeps working on restart (unchanged)',
    async (tenant) => {
      const dbPath = newDbPath();
      const first = await boot(dbPath, undefined, override(tenant));
      await proveIssuance(first, tenant, builtIn);
      await stop(first);
      const again = await boot(dbPath, undefined, override(tenant));
      await proveIssuance(again, tenant, builtIn);
    },
  );

  it.each([MIXED, MIXED.toLowerCase()])(
    'with SEED_FILE a database created with %s keeps working on restart',
    async (tenant) => {
      const dir = { ...(example() as object), tenant: { id: MIXED } };
      const dbPath = newDbPath();
      const first = await boot(dbPath, dir, override(tenant));
      await proveIssuance(first, tenant, fileUser);
      await stop(first);
      const again = await boot(dbPath, dir, override(tenant));
      expect(again.store.tenants.count()).toBe(1);
      await proveIssuance(again, tenant, fileUser);
    },
  );

  it('with SEED_FILE refuses a restart whose tenant spelling differs only in case', async () => {
    const dir = { ...(example() as object), tenant: { id: MIXED } };
    const dbPath = newDbPath();
    await stop(await boot(dbPath, dir, override(MIXED)));
    await expect(boot(dbPath, dir, override(MIXED.toLowerCase()))).rejects.toThrow(
      /differ only in case.*set TENANT_ID/s,
    );
  });
});

describe('restart with edits', () => {
  it('applies edits, prunes removed entities, and leaves portal/signed-up entities alone', async () => {
    const dbPath = newDbPath();
    const first = await boot(dbPath, example());
    const signedUp = first.store.users.create({
      tenantId: T,
      userPrincipalName: 'signedup@example.dev',
      displayName: 'Signed Up',
      mail: 'signedup@example.dev',
    });
    const portalApp = first.store.apps.create({ tenantId: T, displayName: 'Portal app' });
    const hashBefore = (
      first.store.db.prepare('SELECT password_hash AS h FROM users WHERE id = ?').get(ADA) as {
        h: string;
      }
    ).h;
    await stop(first);

    const edited = example() as {
      users: { id: string; displayName: string }[];
      apps: { appId: string }[];
      groups: { members: string[] }[];
    };
    edited.users = edited.users.filter((u) => u.id !== GRACE);
    edited.users[0]!.displayName = 'Ada Edited';
    edited.groups[0]!.members = [ADA];
    edited.apps = edited.apps.filter((a) => a.appId !== DAEMON);

    const second = await boot(dbPath, edited);
    const { store } = second;
    expect(store.users.getById(ADA)!.displayName).toBe('Ada Edited');
    expect(store.users.getById(GRACE)).toBeUndefined();
    expect(store.apps.getByAppId(DAEMON)).toBeUndefined();
    expect(
      store.groups.listMembers('bbbbbbbb-1111-0000-0000-000000000001').map((u) => u.id),
    ).toEqual([ADA]);
    // Untouched: signed-up user, portal-created app, and the unchanged password hash.
    expect(store.users.getById(signedUp.id)).toBeDefined();
    expect(store.apps.getByAppId(portalApp.appId)).toBeDefined();
    expect(
      (
        store.db.prepare('SELECT password_hash AS h FROM users WHERE id = ?').get(ADA) as {
          h: string;
        }
      ).h,
    ).toBe(hashBefore);
  });

  it('is idempotent across restarts', async () => {
    const dbPath = newDbPath();
    const first = await boot(dbPath, example());
    const snapshot = JSON.stringify([
      first.store.users.list(),
      first.store.apps
        .list()
        .map((a) => [
          a.appId,
          first.store.apps.listScopes(a.appId),
          first.store.apps.listRedirectUris(a.appId),
        ]),
    ]);
    await stop(first);
    const second = await boot(dbPath, example());
    const again = JSON.stringify([
      second.store.users.list(),
      second.store.apps
        .list()
        .map((a) => [
          a.appId,
          second.store.apps.listScopes(a.appId),
          second.store.apps.listRedirectUris(a.appId),
        ]),
    ]);
    expect(again).toBe(snapshot);
  });
});

describe('start-up failures', () => {
  it('fails when the persisted tenant differs from the configured one', async () => {
    const dbPath = newDbPath();
    await stop(await boot(dbPath, example()));
    const other = '22222222-2222-2222-2222-222222222222';
    const dir = { ...(example() as object), tenant: { id: other } };
    await expect(
      boot(dbPath, dir, { tenantId: other, issuer: `http://localhost:8443/${other}/v2.0` }),
    ).rejects.toThrow(/belongs to tenant 11111111-1111-1111-1111-111111111111/);
  });

  it('replaces a non-file row that only matches the natural key', async () => {
    const dbPath = newDbPath();
    const plain = await boot(dbPath); // built-in seed owns alice
    const alice = plain.store.users.getByUpn('alice@entralocal.dev')!;
    await stop(plain);
    const dir = {
      version: 1,
      users: [
        { id: ADA, userPrincipalName: 'ALICE@entralocal.dev', displayName: 'Alice from the file' },
      ],
    };
    const app = await boot(dbPath, dir);
    expect(app.store.users.getById(alice.id)).toBeUndefined();
    expect(app.store.users.getById(ADA)!.displayName).toBe('Alice from the file');
  });

  it('exits with code 1 and the conflict message when the file cannot be applied', async () => {
    const dbPath = newDbPath();
    const plain = await boot(dbPath);
    const other = plain.store.apps.create({ tenantId: T, displayName: 'Portal app' });
    const sid = 'dddddddd-0000-0000-0000-0000000000ee';
    plain.store.apps.addScope(other.appId, { id: sid, value: 'taken' });
    await stop(plain);

    const dir = example() as { apps: { appId: string; scopes?: object[] }[] };
    dir.apps[0]!.scopes = [{ id: sid, value: 'access_as_user' }];
    const filePath = join(TMP_DIR, randomUUID() + '.directory.json');
    writeFileSync(filePath, JSON.stringify(dir));
    dbPaths.push(filePath);

    const root = fileURLToPath(new URL('../../', import.meta.url));
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        SEED_FILE: filePath,
        TENANT_ID: T,
        TLS_ENABLED: 'false',
        PORT: '48123',
        LOG_LEVEL: 'silent',
        CONFIG_FILE: join(TMP_DIR, 'no-such-config.json'),
      },
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(other.appId);
    expect(child.stderr).toContain('globally unique');
  });
});

/** Seed through an app whose directory file claims scope id `sid` for the example API. */
async function bootSeedWith(
  first: FastifyInstance,
  dir: { apps: { appId: string; scopes?: object[] }[] },
  sid: string,
) {
  const dbPath = first.config.dbPath;
  const edited = JSON.parse(JSON.stringify(dir)) as typeof dir;
  edited.apps[0]!.scopes = [{ id: sid, value: 'access_as_user' }];
  const config = {
    ...first.config,
    seedFile: 'edited.json',
    directory: parseDirectory(edited, 'edited.json'),
    seedOnStart: false,
  } as Config;
  expect(config.dbPath).toBe(dbPath);
  const second = await buildApp(config);
  running.push(second);
  return second.inject({
    method: 'POST',
    url: '/admin/api/seed',
    headers: JSON_HEADERS,
    payload: {},
  });
}

describe('admin seed / reset', () => {
  it('reset with reseed re-applies the file (and not the built-in seed)', async () => {
    const app = await boot(newDbPath(), example());
    app.store.users.create({
      tenantId: T,
      userPrincipalName: 'extra@example.dev',
      displayName: 'Extra',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/reset',
      headers: JSON_HEADERS,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(
      app.store.users
        .list()
        .map((u) => u.id)
        .sort(),
    ).toEqual([ADA, GRACE]);
    expect(app.store.users.getByUpn('alice@entralocal.dev')).toBeUndefined();
    expect(app.store.apps.count()).toBe(4);
    expect(app.store.apps.verifySecret(DAEMON, 'example-dev-secret-not-for-production')).toBe(true);

    const bare = await app.inject({
      method: 'POST',
      url: '/admin/api/reset',
      headers: JSON_HEADERS,
      payload: { reseed: false },
    });
    expect(bare.statusCode).toBe(200);
    expect(app.store.users.count()).toBe(0);
    // Tracking is cleared with the data, so a later seed starts clean.
    const seeded = await app.inject({
      method: 'POST',
      url: '/admin/api/seed',
      headers: JSON_HEADERS,
      payload: {},
    });
    expect(seeded.json()).toEqual({ seeded: true });
    expect(app.store.users.count()).toBe(2);
  });

  it('POST /admin/api/seed re-applies the file even when a tenant exists', async () => {
    const app = await boot(newDbPath(), example());
    app.store.users.delete(GRACE);
    app.store.apps.delete(DAEMON);
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/seed',
      headers: JSON_HEADERS,
      payload: {},
    });
    expect(res.json()).toEqual({ seeded: true });
    expect(app.store.users.getById(GRACE)).toBeDefined();
    expect(app.store.apps.getByAppId(DAEMON)).toBeDefined();
  });

  it('replaces a portal-created user with the same UPN on seed', async () => {
    const app = await boot(newDbPath(), example());
    app.store.users.delete(ADA);
    const portal = app.store.users.create({
      tenantId: T,
      userPrincipalName: 'ada@example.dev',
      displayName: 'Portal Ada',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/seed',
      headers: JSON_HEADERS,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(app.store.users.getById(portal.id)).toBeUndefined();
    expect(app.store.users.getById(ADA)!.displayName).toBe('Ada Lovelace');
  });

  it('returns 409 and leaves the database unchanged when the file cannot be applied', async () => {
    const dir = example() as { apps: { appId: string; scopes?: object[] }[] };
    const app = await boot(newDbPath(), dir);
    const other = app.store.apps.create({ tenantId: T, displayName: 'Portal app' });
    const sid = 'dddddddd-0000-0000-0000-0000000000ff';
    app.store.apps.addScope(other.appId, { id: sid, value: 'taken' });
    // Next apply (re-seed): a declared app now claims the taken scope id; a pre-existing declared
    // user is removed first, so a non-atomic apply would have re-created it before failing.
    app.store.users.delete(GRACE);
    const res = await bootSeedWith(app, dir, sid);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('conflict');
    expect(body.error.message).toContain(other.appId);
    expect(app.store.users.getById(GRACE)).toBeUndefined();
  });

  it('without a file the seed route keeps its original semantics', async () => {
    const app = await boot(newDbPath());
    const res = await app.inject({
      method: 'POST',
      url: '/admin/api/seed',
      headers: JSON_HEADERS,
      payload: {},
    });
    expect(res.json()).toEqual({ seeded: false });
  });
});

describe('protocol flows against file-declared apps', () => {
  it('issues an auth code for a native app with a custom-scheme redirect and redeems it', async () => {
    const app = await boot(newDbPath(), example());
    const verifier = 'native-verifier-0123456789-0123456789-0123456789';
    const code = await signIn(app, {
      clientId: NATIVE,
      redirectUri: 'myapp://auth',
      scope: 'openid profile',
      userId: ADA,
      verifier,
    });
    expect(code).not.toBe('');
    const res = await redeem(app, {
      clientId: NATIVE,
      redirectUri: 'myapp://auth',
      code,
      verifier,
    });
    expect(res.statusCode).toBe(200);
    const claims = decodeJwt((res.json() as { id_token: string }).id_token);
    expect(claims.aud).toBe(NATIVE);
    expect(claims.oid).toBe(ADA);
    expect(claims.tid).toBe(T);
  });

  it('rejects a redirect URI that is not declared in the file', async () => {
    const app = await boot(newDbPath(), example());
    const params = new URLSearchParams({
      client_id: NATIVE,
      response_type: 'code',
      redirect_uri: 'myapp://other',
      scope: 'openid',
    });
    const res = await app.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${params.toString()}` });
    expect(res.statusCode).toBe(400);
  });

  it('puts email, given_name and family_name in the access token of a file-declared API', async () => {
    const app = await boot(newDbPath(), example());
    const verifier = 'spa-verifier-0123456789-0123456789-0123456789-abc';
    const redirectUri = 'http://localhost:5173/';
    const scope = 'openid profile api://example-api/access_as_user';
    const code = await signIn(app, { clientId: SPA, redirectUri, scope, userId: ADA, verifier });
    const res = await redeem(app, { clientId: SPA, redirectUri, code, verifier });
    expect(res.statusCode).toBe(200);
    const claims = decodeJwt((res.json() as { access_token: string }).access_token);
    expect(claims.aud).toBe(API);
    expect(String(claims.scp).split(' ')).toContain('access_as_user');
    expect(claims.oid).toBe(ADA);
    expect(claims.email).toBe('ada@example.dev');
    expect(claims.given_name).toBe('Ada');
    expect(claims.family_name).toBe('Lovelace');
  });

  it('issues client-credentials tokens with a file-declared secret and app role', async () => {
    const app = await boot(newDbPath(), example());
    const request = (secret: string) =>
      app.inject({
        method: 'POST',
        url: TOKEN_PATH,
        headers: FORM_HEADERS,
        payload: form({
          grant_type: 'client_credentials',
          client_id: DAEMON,
          client_secret: secret,
          scope: `${API}/.default`,
        }),
      });
    const ok = await request('example-dev-secret-not-for-production');
    expect(ok.statusCode).toBe(200);
    const claims = decodeJwt((ok.json() as { access_token: string }).access_token);
    expect(claims.aud).toBe(API);
    expect(claims.roles).toEqual(['Jobs.Run']);
    expect(claims.azp).toBe(DAEMON);

    const bad = await request('wrong-secret');
    expect(bad.statusCode).toBe(401);
  });

  it('keeps a rotated secret working after restart and drops the old one', async () => {
    const dbPath = newDbPath();
    await stop(await boot(dbPath, example()));
    const edited = example() as { apps: { appId: string; secrets?: { value?: string }[] }[] };
    edited.apps.find((a) => a.appId === DAEMON)!.secrets![0]!.value = 'rotated-secret';
    const app = await boot(dbPath, edited);
    expect(app.store.apps.verifySecret(DAEMON, 'rotated-secret')).toBe(true);
    expect(app.store.apps.verifySecret(DAEMON, 'example-dev-secret-not-for-production')).toBe(
      false,
    );
  });
});
