import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { openDatabase } from '../../src/store/db.js';
import { MIGRATIONS, runMigrations } from '../../src/store/migrations/index.js';
import type { AccessTokenClaims } from '../../src/tokens/claims.js';
import { TEST_TENANT_ID, TMP_DIR, makeTestConfig } from '../helpers/constants.js';
import { testSigningKey } from '../helpers/signingKeyFixture.js';

/**
 * Integration tests for the CIAM directory model (spec 2026-12-05_40-external-id-ciam-directory): applying identities and custom
 * attributes from the directory file (including prune), password sign-in by a `userName` identity,
 * Graph `$select` of `identities` / `extension_*`, and migration 004 on an existing database.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

// Ids from entra-local.directory.example.json.
const ADA = 'aaaaaaaa-1111-0000-0000-000000000001';
const GRACE = 'aaaaaaaa-1111-0000-0000-000000000002';
const SPA = 'cccccccc-1111-0000-0000-000000000002';
const DOMAIN = 'example.onmicrosoft.com';
const EXT_COMPANY = 'extension_dddddddd111100000000000000000001_Company';
const EXT_POINTS = 'extension_dddddddd111100000000000000000001_LoyaltyPoints';

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const example = (): Doc => JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as Doc;

const dbPaths: string[] = [];
const booted = new Set<string>();
const running: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of running.splice(0)) await app.close();
  for (const p of dbPaths.splice(0)) {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${p}${suffix}`, { force: true, maxRetries: 5 });
    }
  }
});

function newDbPath(): string {
  mkdirSync(TMP_DIR, { recursive: true });
  const p = join(TMP_DIR, `${randomUUID()}.db`);
  dbPaths.push(p);
  return p;
}

async function boot(
  dbPath: string,
  directory: Doc,
  overrides: Partial<Config> = {},
): Promise<FastifyInstance> {
  const config = {
    ...makeTestConfig(dbPath),
    seedFile: 'test-directory.json',
    directory: parseDirectory(directory, 'test-directory.json'),
    ...overrides,
  } as Config;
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

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const s256 = (v: string): string => createHash('sha256').update(v, 'ascii').digest('base64url');

/** Submit the password form for `username` / `password`; returns the POST response. */
async function passwordSignIn(
  app: FastifyInstance,
  username: string,
  password: string,
  scope = 'openid',
) {
  const params = new URLSearchParams({
    client_id: SPA,
    response_type: 'code',
    redirect_uri: 'http://localhost:5173',
    scope,
    code_challenge: s256('v'),
    code_challenge_method: 'S256',
  });
  const page = await app.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${params.toString()}` });
  expect(page.statusCode).toBe(200);
  const m = /name="__el_state" value="([^"]*)"/.exec(page.body);
  if (!m) throw new Error('signed state not found');
  const signedState = m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
  return app.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: form({ __el_state: signedState, __el_username: username, __el_password: password }),
  });
}

describe('directory file: identities and custom attributes', () => {
  it('applies identities (issuer defaults to tenant.domain) and attributes', async () => {
    const app = await boot(newDbPath(), example());
    const ada = app.store.users.getById(ADA)!;
    expect(ada.customAttributes).toEqual({
      Company: 'Analytical Engines',
      LoyaltyPoints: 42,
      AcceptedTerms: true,
    });
    expect(app.store.users.listIdentities(ADA)).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'ada@example.dev' },
      { signInType: 'userName', issuer: DOMAIN, issuerAssignedId: 'ada' },
    ]);
    expect(app.store.users.listIdentities(GRACE)).toEqual([]);
  });

  it('is authoritative on restart: edits, removals and prune', async () => {
    const dbPath = newDbPath();
    const first = await boot(dbPath, example());
    // Add an identity and an attribute in the store: the file does not declare them.
    first.store.users.replaceIdentities(GRACE, [
      { signInType: 'userName', issuer: DOMAIN, issuerAssignedId: 'portal-added' },
    ]);
    first.store.users.update(GRACE, { customAttributes: { Company: 'Portal' } });
    await stop(first);

    // Restart with an edited file: Ada loses the userName identity and changes an attribute.
    const edited = example();
    edited.users[0].identities = [edited.users[0].identities[0]];
    edited.users[0].customAttributes.Company = 'Renamed';
    const second = await boot(dbPath, edited);
    expect(second.store.users.listIdentities(ADA).map((i) => i.issuerAssignedId)).toEqual([
      'ada@example.dev',
    ]);
    expect(second.store.users.getById(ADA)!.customAttributes.Company).toBe('Renamed');
    // Grace is declared (without identities/attributes): the file wins.
    expect(second.store.users.listIdentities(GRACE)).toEqual([]);
    expect(second.store.users.getById(GRACE)!.customAttributes).toEqual({});
    await stop(second);

    // Remove Ada from the file: she is pruned together with her identities.
    const pruned = example();
    pruned.users = pruned.users.filter((u: Doc) => u.id !== ADA);
    pruned.groups[0].members = [GRACE];
    const third = await boot(dbPath, pruned);
    expect(third.store.users.getById(ADA)).toBeUndefined();
    expect(third.store.users.findByIdentity(DOMAIN, 'ada')).toBeUndefined();
  });

  it('moves an identity between declared users and leaves non-file users alone', async () => {
    const dbPath = newDbPath();
    const first = await boot(dbPath, example());
    const portal = first.store.users.create({
      tenantId: T,
      userPrincipalName: 'portal@example.dev',
      displayName: 'Portal',
    });
    first.store.users.replaceIdentities(portal.id, [
      { signInType: 'userName', issuer: DOMAIN, issuerAssignedId: 'portal' },
    ]);
    await stop(first);

    const moved = example();
    moved.users[1].identities = [moved.users[0].identities[1]]; // 'ada' -> Grace
    moved.users[0].identities = [moved.users[0].identities[0]];
    const second = await boot(dbPath, moved);
    expect(second.store.users.findByIdentity(DOMAIN, 'ada')?.id).toBe(GRACE);
    expect(second.store.users.listIdentities(portal.id)).toHaveLength(1);
    await stop(second);

    // A declared identity held by a non-file user replaces that user.
    const clash = example();
    clash.users[1].identities = [{ signInType: 'userName', issuerAssignedId: 'portal' }];
    const third = await boot(dbPath, clash);
    expect(third.store.users.getById(portal.id)).toBeUndefined();
    expect(third.store.users.findByIdentity(DOMAIN, 'portal')?.id).toBe(GRACE);
  });
});

describe('password sign-in by identity', () => {
  it('signs in with a userName identity (case-insensitive) as well as the UPN', async () => {
    const app = await boot(newDbPath(), example(), { requirePassword: true });
    for (const name of ['ada', 'ADA', 'Ada@Example.dev', 'ada@example.dev']) {
      const res = await passwordSignIn(app, name, 'Password1!');
      expect(res.statusCode, name).toBe(302);
      expect(new URL(res.headers.location as string).searchParams.get('code')).toMatch(/.+/);
    }
  });

  it('rejects a wrong password, an unknown name and a disabled user', async () => {
    const doc = example();
    doc.users[1].identities = [{ signInType: 'userName', issuerAssignedId: 'grace' }];
    doc.users[1].accountEnabled = false;
    const app = await boot(newDbPath(), doc, { requirePassword: true });
    expect((await passwordSignIn(app, 'ada', 'nope')).statusCode).toBe(200);
    expect((await passwordSignIn(app, 'nobody', 'Password1!')).statusCode).toBe(200);
    const disabled = await passwordSignIn(app, 'grace', 'Password1!');
    expect(disabled.statusCode).toBe(200);
    expect(disabled.body).toContain('incorrect');
  });
});

describe('device-code approval sign-in by identity', () => {
  it('accepts a userName identity on the device-code password form', async () => {
    const app = await boot(newDbPath(), example(), { requirePassword: true });
    const device = await app.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/devicecode`,
      headers: FORM_HEADERS,
      payload: form({ client_id: SPA, scope: 'openid' }),
    });
    const { user_code: userCode } = device.json() as { user_code: string };
    const verify = `/${T}/oauth2/v2.0/devicecode/verify`;
    const lookup = await app.inject({
      method: 'POST',
      url: verify,
      headers: FORM_HEADERS,
      payload: form({ __el_step: 'lookup', user_code: userCode }),
    });
    const state = /name="__el_state" value="([^"]*)"/
      .exec(lookup.body)![1]!
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');
    const signIn = (name: string, password: string) =>
      app.inject({
        method: 'POST',
        url: verify,
        headers: FORM_HEADERS,
        payload: form({
          __el_step: 'signin',
          __el_state: state,
          __el_username: name,
          __el_password: password,
        }),
      });
    expect((await signIn('ada', 'wrong')).body).not.toContain('Approve sign-in');
    const ok = await signIn('ADA', 'Password1!');
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('Approve sign-in');
  });
});

describe('Graph $select of identities and extension attributes', () => {
  async function token(app: FastifyInstance, oid: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claims: AccessTokenClaims = {
      iss: `http://localhost:8443/${T}/v2.0`,
      sub: 's',
      aud: 'https://graph.microsoft.com',
      exp: now + 3600,
      iat: now,
      nbf: now,
      tid: T,
      azp: SPA,
      appid: SPA,
      oid,
      scp: 'User.Read',
      ver: '2.0',
    };
    return app.tokenService.mintAccessToken(T, claims);
  }

  const get = (app: FastifyInstance, url: string, bearer: string) =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });

  it('keeps the default shape and adds the properties only when selected', async () => {
    const app = await boot(newDbPath(), example());
    const bearer = await token(app, ADA);

    const plain = (await get(app, `/graph/v1.0/users/${ADA}`, bearer)).json() as Doc;
    expect(Object.keys(plain).sort()).toEqual(
      [
        '@odata.context',
        'accountEnabled',
        'displayName',
        'givenName',
        'id',
        'mail',
        'surname',
        'userPrincipalName',
      ].sort(),
    );

    const selected = (
      await get(
        app,
        `/graph/v1.0/users/${ADA}?$select=id,identities,${EXT_COMPANY},${EXT_POINTS.toUpperCase().replace('EXTENSION', 'extension')}`,
        bearer,
      )
    ).json() as Doc;
    expect(selected.identities).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'ada@example.dev' },
      { signInType: 'userName', issuer: DOMAIN, issuerAssignedId: 'ada' },
    ]);
    expect(selected[EXT_COMPANY]).toBe('Analytical Engines');
    // Only attributes the request names are returned.
    expect(selected).not.toHaveProperty('extension_dddddddd111100000000000000000001_AcceptedTerms');

    // me, list and a user without identities / attributes.
    const me = (await get(app, `/graph/v1.0/me?$select=identities,${EXT_COMPANY}`, bearer)).json();
    expect((me as Doc)[EXT_COMPANY]).toBe('Analytical Engines');
    const list = (
      await get(app, `/graph/v1.0/users?$select=identities,${EXT_COMPANY}`, bearer)
    ).json() as { value: Doc[] };
    const grace = list.value.find((u) => u.id === GRACE)!;
    expect(grace.identities).toEqual([]);
    expect(grace).not.toHaveProperty(EXT_COMPANY);
    const unselected = (await get(app, '/graph/v1.0/users', bearer)).json() as { value: Doc[] };
    expect(unselected.value[0]).not.toHaveProperty('identities');
  });
});

describe('migration 4 on an existing database', () => {
  it('upgrades a database at version 3, keeping its users', () => {
    const dbPath = newDbPath();
    const db = openDatabase(dbPath);
    db.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, name TEXT);',
    );
    for (const m of MIGRATIONS.filter((x) => x.version <= 3)) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at, name) VALUES (?, 1, ?)').run(
        m.version,
        m.name,
      );
    }
    db.prepare(
      'INSERT INTO tenants (id, display_name, issuer, created_at) VALUES (?, ?, ?, 1)',
    ).run(T, 'T', 'i');
    db.prepare(
      `INSERT INTO users (id, tenant_id, user_principal_name, display_name, created_at)
       VALUES ('u1', ?, 'old@x.dev', 'Old', 1)`,
    ).run(T);

    expect(runMigrations(db, () => 2)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(runMigrations(db, () => 3)).toEqual([]);

    const row = db.prepare('SELECT custom_attributes FROM users WHERE id = ?').get('u1');
    expect(row).toEqual({ custom_attributes: null });
    db.prepare(
      "INSERT INTO user_identities (user_id, sign_in_type, issuer, issuer_assigned_id) VALUES ('u1', 'userName', 'I', 'X')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO user_identities (user_id, sign_in_type, issuer, issuer_assigned_id) VALUES ('u1', 'userName', 'i', 'x')",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    db.prepare("INSERT INTO deleted_items (id, kind, deleted_at) VALUES ('d', 'user', 1)").run();
    db.exec('DELETE FROM users');
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_identities').get()).toEqual({ n: 0 });
    db.close();
  });
});

describe('directory file: requestedAccessTokenVersion', () => {
  it('persists the version, updates it on re-apply and clears it when removed', async () => {
    const dbPath = newDbPath();
    const dir = example();
    dir.apps[0].requestedAccessTokenVersion = 1;
    let app = await boot(dbPath, dir);
    const appId = dir.apps[0].appId as string;
    expect(app.store.apps.getByAppId(appId)?.requestedAccessTokenVersion).toBe(1);
    await stop(app);

    dir.apps[0].requestedAccessTokenVersion = 2;
    app = await boot(dbPath, dir);
    expect(app.store.apps.getByAppId(appId)?.requestedAccessTokenVersion).toBe(2);
    await stop(app);

    delete dir.apps[0].requestedAccessTokenVersion;
    app = await boot(dbPath, dir);
    expect(app.store.apps.getByAppId(appId)?.requestedAccessTokenVersion).toBeNull();
  });
});

describe('extension attributes as optional claims', () => {
  const API = 'cccccccc-1111-0000-0000-000000000001';
  const EXT_TERMS = 'extension_dddddddd111100000000000000000001_AcceptedTerms';
  const claimsOf = (jwt: string): Doc =>
    JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Doc;

  async function tokens(app: FastifyInstance, username: string) {
    const scope = 'openid api://example-api/access_as_user';
    const signIn = await passwordSignIn(app, username, 'Password1!', scope);
    const code = new URL(signIn.headers.location as string).searchParams.get('code')!;
    const res = await app.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/token`,
      headers: FORM_HEADERS,
      payload: form({
        grant_type: 'authorization_code',
        client_id: SPA,
        code,
        redirect_uri: 'http://localhost:5173',
        code_verifier: 'v',
      }),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id_token: string; access_token: string };
    return { id: claimsOf(body.id_token), access: claimsOf(body.access_token) };
  }

  const configured = (): Doc => {
    const doc = example();
    const claims = [EXT_COMPANY, EXT_POINTS, EXT_TERMS.toLowerCase()];
    const list = claims.map((name) => ({ name }));
    doc.apps.find((a: Doc) => a.appId === SPA).optionalClaims = {
      idToken: [...list],
      accessToken: [],
    };
    doc.apps.find((a: Doc) => a.appId === API).optionalClaims = {
      idToken: [],
      accessToken: [...list],
    };
    return doc;
  };

  it('emits typed values in ID and access tokens, under the declared spelling', async () => {
    const app = await boot(newDbPath(), configured(), { requirePassword: true });
    const { id, access } = await tokens(app, 'ada');
    for (const claims of [id, access]) {
      expect(claims[EXT_COMPANY]).toBe('Analytical Engines');
      expect(claims[EXT_POINTS]).toBe(42);
      expect(claims[EXT_TERMS]).toBe(true);
    }
  });

  it('omits a claim the user has no value for', async () => {
    const app = await boot(newDbPath(), configured(), { requirePassword: true });
    const { id, access } = await tokens(app, 'grace@example.dev');
    for (const claims of [id, access]) {
      expect(claims).not.toHaveProperty(EXT_COMPANY);
      expect(claims).not.toHaveProperty(EXT_POINTS);
    }
  });

  it('does not warn for declared attributes but still flags foreign and undeclared names', () => {
    const doc = configured();
    doc.apps
      .find((a: Doc) => a.appId === SPA)
      .optionalClaims.idToken.push(
        { name: 'extension_dddddddd111100000000000000000001_Nope' },
        { name: 'extension_eeeeeeee111100000000000000000001_Company' },
      );
    const warnings = parseDirectory(doc, 'test-directory.json').warnings;
    expect(warnings).toHaveLength(2);
    expect(warnings.some((w) => w.includes('_Nope'))).toBe(true);
    expect(warnings.some((w) => w.includes('eeeeeeee'))).toBe(true);
  });
});
