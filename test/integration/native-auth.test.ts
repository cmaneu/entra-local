import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeDeliveryRequest, CodeSender } from '../../src/identity/codeDelivery.js';
import { resolveTenantDomain } from '../../src/config/directoryFile.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for the native-authentication sign-in slice (spec 2026-12-05_40-external-id-native-auth): `/initiate`,
 * `/challenge` and the `password` / `oob` grants on `/token`, driven in-process with the exact
 * request shapes a native-auth client sends (form POST, `client_id` first, `challenge_type=password
 * oob redirect`).
 */

const T = TEST_TENANT_ID;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const KEYS_PATH = `/${T}/discovery/v2.0/keys`;
const SPA = SEED.appSpaId;
const OTHER_PUBLIC = SEED.appSpaFrontId;
const CONFIDENTIAL = SEED.appDaemonId;
const SCOPE = `openid profile offline_access api://${SPA}/${SEED.spaScopeValue}`;
const ALL_TYPES = 'password oob redirect';
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

const ALICE = 'alice@entralocal.dev';
const ALICE_PASSWORD = SEED.userPassword;
const OTP_USER = 'otp.user@example.dev';
const DISABLED_USER = 'disabled.user@example.dev';
const DRIVER_UPN = 'driver.upn@example.dev';
const DRIVER_NAME = 'driver01';
const DRIVER_PASSWORD = 'Driver-pass1';
const NO_ADDRESS_USER = 'noaddress';

let ctx: TestApp;

beforeEach(() => {
  vi.useRealTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

/** A native-auth app with a fixed set of users (see the constants above). */
async function startApp(
  overrides: Parameters<typeof buildTestApp>[0] = {},
  options: Parameters<typeof buildTestApp>[1] = {},
): Promise<void> {
  ctx = await buildTestApp({ nativeAuth: true, ...overrides }, options);
  const users = ctx.app.store.users;
  users.create({
    tenantId: T,
    userPrincipalName: OTP_USER,
    mail: OTP_USER,
    displayName: 'Otp User',
    givenName: 'Otp',
    surname: 'User',
  });
  users.create({
    tenantId: T,
    userPrincipalName: DISABLED_USER,
    mail: DISABLED_USER,
    displayName: 'Disabled User',
    password: ALICE_PASSWORD,
    accountEnabled: false,
  });
  const driver = users.create({
    tenantId: T,
    userPrincipalName: DRIVER_UPN,
    displayName: 'Driver One',
    givenName: 'Driver',
    surname: 'One',
    password: DRIVER_PASSWORD,
  });
  users.replaceIdentities(driver.id, [
    {
      signInType: 'userName',
      issuer: resolveTenantDomain(ctx.config.directory, T),
      issuerAssignedId: DRIVER_NAME,
    },
  ]);
  users.create({
    tenantId: T,
    userPrincipalName: NO_ADDRESS_USER,
    displayName: 'No Address',
  });
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

async function post(path: string, fields: Record<string, string>, headers = {}) {
  return ctx.inject({
    method: 'POST',
    url: path,
    headers: { ...FORM_HEADERS, ...headers },
    payload: form(fields),
  });
}

const initiate = (username: string, types = ALL_TYPES, extra: Record<string, string> = {}) =>
  post(INITIATE_PATH, { client_id: SPA, username, challenge_type: types, ...extra });

const challenge = (token: string, types = ALL_TYPES, headers = {}) =>
  post(
    CHALLENGE_PATH,
    { client_id: SPA, continuation_token: token, challenge_type: types },
    headers,
  );

const tokenPassword = (token: string, password: string, extra: Record<string, string> = {}) =>
  post(TOKEN_PATH, {
    client_id: SPA,
    continuation_token: token,
    grant_type: 'password',
    password,
    scope: SCOPE,
    ...extra,
  });

const tokenOob = (token: string, oob: string, extra: Record<string, string> = {}) =>
  post(TOKEN_PATH, {
    client_id: SPA,
    continuation_token: token,
    grant_type: 'oob',
    oob,
    scope: SCOPE,
    ...extra,
  });

async function jwks(): Promise<ReturnType<typeof createLocalJWKSet>> {
  const res = await ctx.inject({ method: 'GET', url: KEYS_PATH });
  return createLocalJWKSet(JSON.parse(res.body) as JSONWebKeySet);
}

interface OutboxEntry {
  requestType: string;
  surface: string;
  clientId: string;
  to: string;
  code: string;
  channel: string;
}

async function outbox(to: string): Promise<OutboxEntry[]> {
  const res = await ctx.inject({
    method: 'GET',
    url: `/admin/api/outbox?to=${encodeURIComponent(to)}`,
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { value: OutboxEntry[] }).value;
}

const ERROR_KEYS = [
  'correlation_id',
  'error',
  'error_codes',
  'error_description',
  'timestamp',
  'trace_id',
];

const DESCRIPTION_SUFFIX =
  /\r\nTrace ID: (\S+)\r\nCorrelation ID: (\S+)\r\nTimestamp: (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z)$/;

/** Assert the canonical native-auth error: 400 with the full field set. */
function expectError(
  res: Awaited<ReturnType<typeof post>>,
  error: string,
  codes: number[],
  extra: { suberror?: string; description?: string | RegExp } = {},
): Record<string, unknown> {
  expect(res.statusCode).toBe(400);
  expect(res.headers['content-type']).toContain('application/json');
  const body = res.json() as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(
    [...ERROR_KEYS, ...(extra.suberror ? ['suberror'] : [])].sort(),
  );
  expect(body.error).toBe(error);
  expect(body.error_codes).toEqual(codes);
  expect(typeof body.timestamp).toBe('string');
  expect(typeof body.trace_id).toBe('string');
  expect(typeof body.correlation_id).toBe('string');
  if (extra.suberror) expect(body.suberror).toBe(extra.suberror);
  const text = body.error_description as string;
  const suffix = DESCRIPTION_SUFFIX.exec(text);
  expect(suffix).not.toBeNull();
  expect(suffix![1]).toBe(body.trace_id);
  expect(suffix![2]).toBe(body.correlation_id);
  expect(suffix![3]).toBe(body.timestamp);
  expect(res.headers['x-ms-request-id']).toBe(body.trace_id);
  const description = text.slice(0, suffix!.index);
  if (typeof extra.description === 'string') expect(description).toBe(extra.description);
  if (extra.description instanceof RegExp) expect(description).toMatch(extra.description);
  return body;
}

interface TokenBody {
  token_type?: string;
  expires_in?: number;
  ext_expires_in?: number;
  scope?: string;
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  client_info?: string;
}

/** Assert a successful token response and verify both JWTs against the JWKS. */
async function expectTokens(
  res: Awaited<ReturnType<typeof post>>,
  upn: string,
  opts: { refresh?: boolean } = {},
): Promise<TokenBody> {
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers.pragma).toBe('no-cache');
  const body = res.json() as TokenBody;
  expect(body.token_type).toBe('Bearer');
  expect(typeof body.expires_in).toBe('number');
  expect(typeof body.ext_expires_in).toBe('number');
  expect(body.scope).toBe(SCOPE);
  expect(typeof body.client_info).toBe('string');
  expect(typeof body.refresh_token === 'string').toBe(opts.refresh ?? true);

  const set = await jwks();
  const access = await jwtVerify(body.access_token as string, set);
  expect(access.payload.iss).toBe(ctx.config.issuer);
  expect(access.payload.aud).toBe(SPA);
  expect(access.payload.scp).toContain(SEED.spaScopeValue);
  const id = await jwtVerify(body.id_token as string, set);
  expect(id.payload.iss).toBe(ctx.config.issuer);
  expect(id.payload.aud).toBe(SPA);
  expect(id.payload.tid).toBe(T);
  expect(id.payload.preferred_username).toBe(upn);
  expect(typeof id.payload.oid).toBe('string');
  return body;
}

/** Initiate + challenge for an oob user; returns the oob-step token and the sent code. */
async function oobChallenge(username = OTP_USER): Promise<{ token: string; code: string }> {
  const init = await initiate(username);
  expect(init.statusCode).toBe(200);
  const res = await challenge((init.json() as { continuation_token: string }).continuation_token);
  expect(res.statusCode).toBe(200);
  const token = (res.json() as { continuation_token: string }).continuation_token;
  const [entry] = await outbox(username);
  return { token, code: entry!.code };
}

describe('sequence A: initiate, challenge (password), token password, refresh', () => {
  it('signs a password user in and the refresh token works', async () => {
    await startApp();

    const init = await initiate(ALICE);
    expect(init.statusCode).toBe(200);
    expect(init.headers['cache-control']).toBe('no-store');
    expect(init.headers.pragma).toBe('no-cache');
    const initBody = init.json() as Record<string, unknown>;
    expect(Object.keys(initBody)).toEqual(['continuation_token']);

    const chal = await challenge(initBody.continuation_token as string);
    expect(chal.statusCode).toBe(200);
    expect(chal.headers['cache-control']).toBe('no-store');
    const chalBody = chal.json() as Record<string, unknown>;
    expect(Object.keys(chalBody).sort()).toEqual(['challenge_type', 'continuation_token']);
    expect(chalBody.challenge_type).toBe('password');

    const tokens = await expectTokens(
      await tokenPassword(chalBody.continuation_token as string, ALICE_PASSWORD),
      ALICE,
    );

    const refreshed = await post(TOKEN_PATH, {
      client_id: SPA,
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token as string,
      scope: SCOPE,
    });
    expect(refreshed.statusCode).toBe(200);
    const refreshedBody = refreshed.json() as TokenBody;
    expect(typeof refreshedBody.access_token).toBe('string');
    expect(typeof refreshedBody.id_token).toBe('string');
    expect(refreshedBody.refresh_token).not.toBe(tokens.refresh_token);
  });

  it('echoes client-request-id as correlation_id on errors', async () => {
    await startApp();
    const res = await post(
      INITIATE_PATH,
      { client_id: SPA, username: 'nobody@example.dev', challenge_type: ALL_TYPES },
      { 'client-request-id': 'req-123' },
    );
    expect(expectError(res, 'user_not_found', [50034]).correlation_id).toBe('req-123');
    expect(res.headers['client-request-id']).toBe('req-123');
  });

  it('exposes the trace headers to cross-origin browser clients', async () => {
    await startApp();
    const res = await post(
      INITIATE_PATH,
      { client_id: SPA, username: ALICE, challenge_type: ALL_TYPES },
      { origin: 'https://app.example.dev' },
    );
    const exposed = String(res.headers['access-control-expose-headers']).toLowerCase();
    expect(exposed).toContain('x-ms-request-id');
    expect(exposed).toContain('client-request-id');
  });

  it('sets x-ms-request-id on successful answers and equal to trace_id on errors', async () => {
    await startApp();
    const ok = await initiate(ALICE);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['x-ms-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const bad = await initiate('nobody@example.dev');
    const body = expectError(bad, 'user_not_found', [50034]);
    expect(bad.headers['x-ms-request-id']).toBe(body.trace_id);
    // A client-request-id that is not a valid header token is not echoed.
    const odd = await post(
      INITIATE_PATH,
      { client_id: SPA, username: ALICE, challenge_type: ALL_TYPES },
      { 'client-request-id': 'has space' },
    );
    expect(odd.headers['client-request-id']).toBeUndefined();
  });

  it('ignores a client_secret sent by a public client', async () => {
    await startApp();
    const res = await initiate(ALICE, ALL_TYPES, { client_secret: 'ignored' });
    expect(res.statusCode).toBe(200);
  });

  it('ignores a client_secret sent by a public client on the password grant', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    await expectTokens(
      await tokenPassword(token, ALICE_PASSWORD, { client_secret: 'ignored' }),
      ALICE,
    );
  });

  it('returns no refresh_token without offline_access', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    const scope = `openid profile api://${SPA}/${SEED.spaScopeValue}`;
    const res = await tokenPassword(token, ALICE_PASSWORD, { scope });
    expect(res.statusCode).toBe(200);
    const body = res.json() as TokenBody;
    expect(body.refresh_token).toBeUndefined();
    expect(typeof body.access_token).toBe('string');
  });
});

describe('sequence B: oob sign-in', () => {
  it('sends a code, rejects a wrong one, then accepts the right one with the same token', async () => {
    await startApp();
    const init = await initiate(OTP_USER);
    expect(init.statusCode).toBe(200);
    const initToken = (init.json() as { continuation_token: string }).continuation_token;

    const chal = await challenge(initToken);
    expect(chal.statusCode).toBe(200);
    const chalBody = chal.json() as Record<string, unknown>;
    expect(Object.keys(chalBody).sort()).toEqual([
      'binding_method',
      'challenge_channel',
      'challenge_target_label',
      'challenge_type',
      'code_length',
      'continuation_token',
      'interval',
    ]);
    expect(chalBody).toMatchObject({
      challenge_type: 'oob',
      binding_method: 'prompt',
      challenge_target_label: 'o***r@ex**p**.dev',
      challenge_channel: 'email',
      code_length: 8,
      interval: 300,
    });
    expect(typeof chalBody.code_length).toBe('number');
    expect(typeof chalBody.interval).toBe('number');

    const entries = await outbox(OTP_USER);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      requestType: 'signIn',
      surface: 'native',
      clientId: SPA,
      channel: 'email',
      to: OTP_USER,
    });
    const code = entries[0]!.code;
    expect(code).toMatch(/^\d{8}$/);

    const token = chalBody.continuation_token as string;
    const wrong = await tokenOob(token, code === '00000000' ? '00000001' : '00000000');
    expectError(wrong, 'invalid_grant', [50181], { suberror: 'invalid_oob_value' });

    await expectTokens(await tokenOob(token, ` ${code} `), OTP_USER);
  });

  it('resend: a second challenge with the oob-step token sends a new code; the newest works', async () => {
    await startApp();
    const { token: first, code: firstCode } = await oobChallenge();

    const again = await challenge(first, ALL_TYPES, { 'accept-language': 'fr-FR,fr;q=0.9' });
    expect(again.statusCode).toBe(200);
    const second = (again.json() as { continuation_token: string }).continuation_token;
    const entries = await outbox(OTP_USER);
    expect(entries).toHaveLength(2);
    const secondCode = entries[0]!.code;
    expect(entries[1]!.code).toBe(firstCode);

    if (secondCode !== firstCode) {
      expectError(await tokenOob(second, firstCode), 'invalid_grant', [50181], {
        suberror: 'invalid_oob_value',
      });
      // The resend invalidated the first code, even with the first token it was sent with.
      expectError(await tokenOob(first, firstCode), 'invalid_grant', [50181], {
        suberror: 'invalid_oob_value',
      });
    }
    await expectTokens(await tokenOob(second, secondCode), OTP_USER);
  });
});

describe('sequence C: sign in by user name', () => {
  it('finds a driver by a userName identity, in any case', async () => {
    await startApp();
    const init = await initiate('DRIVER01');
    expect(init.statusCode).toBe(200);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    expect((chal.json() as { challenge_type: string }).challenge_type).toBe('password');
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    await expectTokens(await tokenPassword(token, DRIVER_PASSWORD), DRIVER_UPN);
  });
});

describe('sequence D: wrong password, then the right one with the same token', () => {
  it('rejects 50126 and then accepts the retry', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;

    expectError(await tokenPassword(token, 'wrong'), 'invalid_grant', [50126], {
      description: 'AADSTS50126: Error validating credentials due to invalid username or password.',
    });
    await expectTokens(await tokenPassword(token, ALICE_PASSWORD), ALICE);
  });
});

describe('/initiate errors and method selection', () => {
  it('rejects an unknown user without a continuation token', async () => {
    await startApp();
    const body = expectError(await initiate('nobody@example.dev'), 'user_not_found', [50034]);
    expect(body.continuation_token).toBeUndefined();
  });

  it('rejects each missing parameter with 900144 (client_id is 90100)', async () => {
    await startApp();
    const full = { client_id: SPA, username: ALICE, challenge_type: ALL_TYPES };
    for (const name of ['username', 'challenge_type'] as const) {
      const fields: Record<string, string> = { ...full };
      delete fields[name];
      expectError(await post(INITIATE_PATH, fields), 'invalid_request', [900144], {
        description: new RegExp(`'${name}'`),
      });
    }
    const { client_id: _clientId, ...noClient } = full;
    void _clientId;
    expectError(await post(INITIATE_PATH, noClient), 'invalid_request', [90100], {
      description: /client_id parameter/,
    });
  });

  it('rejects an empty and a non-GUID client_id with 90100', async () => {
    await startApp();
    for (const clientId of ['', 'unknown-client']) {
      const res = await post(INITIATE_PATH, {
        client_id: clientId,
        username: ALICE,
        challenge_type: ALL_TYPES,
      });
      expectError(res, 'invalid_request', [90100], {
        description: /client_id parameter is empty or not valid/,
      });
    }
  });

  it("requires 'redirect' in challenge_type", async () => {
    await startApp();
    expectError(await initiate(ALICE, 'password oob'), 'invalid_request', [901007], {
      description: /redirect/,
    });
    // An unsupported value is reported before the missing redirect.
    expectError(await initiate(ALICE, 'magic'), 'invalid_request', [90100], {
      description: /unsupported challenge type/,
    });
    expectError(await initiate(ALICE, 'password magic redirect'), 'invalid_request', [90100], {
      description: /unsupported challenge type/,
    });
  });

  it('answers redirect when the account cannot use an offered method', async () => {
    await startApp();
    // Password user, client offers no password.
    const a = await initiate(ALICE, 'oob redirect');
    expect(a.json()).toEqual({ challenge_type: 'redirect' });
    // OTP user, client offers no oob.
    const b = await initiate(OTP_USER, 'password redirect');
    expect(b.json()).toEqual({ challenge_type: 'redirect' });
    // No password and no delivery address.
    const c = await initiate(NO_ADDRESS_USER);
    expect(c.json()).toEqual({ challenge_type: 'redirect' });
  });

  it('rejects an unknown client on all three endpoints', async () => {
    await startApp();
    const unknown = 'cccccccc-0000-0000-0000-00000000ffff';
    const init = await post(INITIATE_PATH, {
      client_id: unknown,
      username: ALICE,
      challenge_type: ALL_TYPES,
    });
    expectError(init, 'unauthorized_client', [700016], { description: new RegExp(unknown) });
    const chal = await post(CHALLENGE_PATH, {
      client_id: unknown,
      continuation_token: 'x',
      challenge_type: ALL_TYPES,
    });
    expectError(chal, 'unauthorized_client', [700016]);
    const tok = await post(TOKEN_PATH, {
      client_id: unknown,
      continuation_token: 'x',
      grant_type: 'password',
      password: 'x',
      scope: SCOPE,
    });
    expectError(tok, 'unauthorized_client', [700016]);
  });

  it('rejects a confidential client on all three endpoints', async () => {
    await startApp();
    const init = await post(INITIATE_PATH, {
      client_id: CONFIDENTIAL,
      username: ALICE,
      challenge_type: ALL_TYPES,
    });
    expectError(init, 'invalid_client', [700016], { suberror: 'nativeauthapi_disabled' });
    expectError(
      await post(CHALLENGE_PATH, {
        client_id: CONFIDENTIAL,
        continuation_token: 'x',
        challenge_type: ALL_TYPES,
      }),
      'invalid_client',
      [700016],
      { suberror: 'nativeauthapi_disabled' },
    );
    expectError(
      await post(TOKEN_PATH, {
        client_id: CONFIDENTIAL,
        continuation_token: 'x',
        grant_type: 'oob',
        oob: '1',
        scope: SCOPE,
      }),
      'invalid_client',
      [700016],
      { suberror: 'nativeauthapi_disabled' },
    );
  });

  it('answers an unknown tenant with 400 invalid_request', async () => {
    await startApp();
    const res = await post('/not-a-tenant/oauth2/v2.0/initiate', {
      client_id: SPA,
      username: ALICE,
      challenge_type: ALL_TYPES,
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toBe('invalid_request');
  });

  it('lets a disabled account through /initiate and /challenge and rejects it at /token', async () => {
    await startApp();
    const init = await initiate(DISABLED_USER);
    expect(init.statusCode).toBe(200);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    expect(chal.statusCode).toBe(200);
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    // The credential is checked first: a wrong password does not reveal the disabled state.
    expectError(await tokenPassword(token, 'wrong'), 'invalid_grant', [50126]);
    expectError(await tokenPassword(token, ALICE_PASSWORD), 'invalid_grant', [50057], {
      description: 'AADSTS50057: The user account is disabled.',
    });
  });
});

describe('/challenge errors', () => {
  it('rejects each missing parameter', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    const full = { client_id: SPA, continuation_token: token, challenge_type: ALL_TYPES };
    const { continuation_token: _token, ...noToken } = full;
    void _token;
    expectError(await post(CHALLENGE_PATH, noToken), 'invalid_request', [900144], {
      description: /'continuation_token'/,
    });
    const { client_id: _clientId, ...noClient } = full;
    void _clientId;
    expectError(await post(CHALLENGE_PATH, noClient), 'invalid_request', [90100], {
      description: /client_id parameter/,
    });
    expectError(await challenge(token, 'password oob'), 'invalid_request', [901007], {
      description: /redirect/,
    });
    expectError(await challenge(token, 'password magic redirect'), 'invalid_request', [90100], {
      description: /unsupported challenge type/,
    });
  });

  it('uses the stored list, and a list sent to /challenge replaces it for later resends', async () => {
    await startApp();
    const otp = ctx.app.store.users.findBySignInName(OTP_USER)!;

    // Stored list without password: once the user has a password, /challenge without a list redirects.
    const a = await initiate(OTP_USER, 'oob redirect');
    const tokenA = (a.json() as { continuation_token: string }).continuation_token;
    ctx.app.store.users.update(otp.id, { password: ALICE_PASSWORD });
    const noList = await post(CHALLENGE_PATH, { client_id: SPA, continuation_token: tokenA });
    expect(noList.json()).toEqual({ challenge_type: 'redirect' });
    ctx.app.store.users.update(otp.id, { password: null });

    // A list sent to /challenge is carried into the next token and used by a resend without a list.
    const b = await initiate(OTP_USER, ALL_TYPES);
    const tokenB = (b.json() as { continuation_token: string }).continuation_token;
    const sentList = await challenge(tokenB, 'oob redirect');
    expect(sentList.json()).toMatchObject({ challenge_type: 'oob' });
    const tokenC = (sentList.json() as { continuation_token: string }).continuation_token;
    ctx.app.store.users.update(otp.id, { password: ALICE_PASSWORD });
    const resend = await post(CHALLENGE_PATH, { client_id: SPA, continuation_token: tokenC });
    expect(resend.json()).toEqual({ challenge_type: 'redirect' });
  });

  it('takes the challenge_type list from /initiate when /challenge sends none', async () => {
    await startApp();
    // A password user: the stored list offers password.
    const pw = await initiate(ALICE);
    const pwToken = (pw.json() as { continuation_token: string }).continuation_token;
    const { challenge_type: _omit, ...noTypes } = {
      client_id: SPA,
      continuation_token: pwToken,
      challenge_type: ALL_TYPES,
    };
    void _omit;
    const pwChallenge = await post(CHALLENGE_PATH, noTypes);
    expect(pwChallenge.statusCode).toBe(200);
    expect(pwChallenge.json()).toMatchObject({ challenge_type: 'password' });

    // An OTP user: oob, and a resend without challenge_type works the same.
    const otp = await initiate(OTP_USER);
    let otpToken = (otp.json() as { continuation_token: string }).continuation_token;
    for (let i = 0; i < 2; i++) {
      const res = await post(CHALLENGE_PATH, {
        client_id: SPA,
        continuation_token: otpToken,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ challenge_type: 'oob' });
      otpToken = (res.json() as { continuation_token: string }).continuation_token;
    }
    // The list carried by the token still gates: an oob-less initiate list gives redirect.
    const gated = await initiate(OTP_USER, 'password redirect');
    expect(gated.json()).toEqual({ challenge_type: 'redirect' });
  });

  it('rejects a tampered token and a token issued to another client', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const token = (init.json() as { continuation_token: string }).continuation_token;

    const raw = Buffer.from(token, 'base64url');
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0x01;
    expectError(await challenge(raw.toString('base64url')), 'invalid_grant', [55200]);
    expectError(await challenge('garbage'), 'invalid_grant', [55200]);

    const other = await post(CHALLENGE_PATH, {
      client_id: OTHER_PUBLIC,
      continuation_token: token,
      challenge_type: ALL_TYPES,
    });
    expectError(other, 'invalid_grant', [55200]);
  });

  it('rejects an expired token', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expectError(await challenge(token), 'expired_token', [552003]);
  });

  it('answers redirect for a password user whose client offers only oob and redirect', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    const res = await challenge(token, 'oob redirect');
    expect(res.json()).toEqual({ challenge_type: 'redirect' });
  });

  it('rejects a token whose user has been deleted', async () => {
    await startApp();
    const init = await initiate(OTP_USER);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    const user = ctx.app.store.users.findBySignInName(OTP_USER)!;
    ctx.app.store.users.delete(user.id);
    expectError(await challenge(token), 'invalid_grant', [50034]);
  });
});

describe('/token errors', () => {
  it('rejects missing parameters', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    const full = {
      client_id: SPA,
      continuation_token: token,
      grant_type: 'password',
      password: ALICE_PASSWORD,
      scope: SCOPE,
    };
    for (const name of ['continuation_token', 'password'] as const) {
      const fields: Record<string, string> = { ...full };
      delete fields[name];
      expectError(await post(TOKEN_PATH, fields), 'invalid_request', [900144], {
        description: new RegExp(`'${name}'`),
      });
    }
    const { client_id: _clientId, ...noClient } = full;
    void _clientId;
    expectError(await post(TOKEN_PATH, noClient), 'invalid_request', [90100], {
      description: /client_id parameter/,
    });
    const { scope: _scope, ...noScope } = full;
    void _scope;
    expectError(await post(TOKEN_PATH, noScope), 'invalid_scope', [70011]);
  });

  it('rejects a missing oob', async () => {
    await startApp();
    const { token } = await oobChallenge();
    const res = await post(TOKEN_PATH, {
      client_id: SPA,
      continuation_token: token,
      grant_type: 'oob',
      scope: SCOPE,
    });
    expectError(res, 'invalid_request', [900144], { description: /'oob'/ });
  });

  it('rejects the wrong step in both directions', async () => {
    await startApp();
    // An initiate token is neither a password nor an oob token.
    const init = await initiate(ALICE);
    const initToken = (init.json() as { continuation_token: string }).continuation_token;
    expectError(await tokenPassword(initToken, ALICE_PASSWORD), 'invalid_request', [90100]);
    expectError(await tokenOob(initToken, '12345678'), 'invalid_request', [90100]);

    // A password-step token cannot redeem oob.
    const chal = await challenge(initToken);
    const passwordToken = (chal.json() as { continuation_token: string }).continuation_token;
    expectError(await tokenOob(passwordToken, '12345678'), 'invalid_request', [90100]);

    // An oob-step token cannot redeem password.
    const { token: oobToken } = await oobChallenge();
    expectError(await tokenPassword(oobToken, ALICE_PASSWORD), 'invalid_request', [90100]);
  });

  it('rejects an invalid scope', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    expectError(
      await tokenPassword(token, ALICE_PASSWORD, { scope: 'openid api://unknown/x' }),
      'invalid_scope',
      [70011],
    );
  });

  it('rejects a token used by another public client and a tampered token', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    expectError(
      await tokenPassword(token, ALICE_PASSWORD, { client_id: OTHER_PUBLIC }),
      'invalid_grant',
      [55200],
    );
    // Flip the last byte (appending a character is ignored when the length is a multiple of 4).
    const raw = Buffer.from(token, 'base64url');
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0x01;
    expectError(
      await tokenPassword(raw.toString('base64url'), ALICE_PASSWORD),
      'invalid_grant',
      [55200],
    );
  });

  it('rejects an expired token', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const chal = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expectError(await tokenPassword(token, ALICE_PASSWORD), 'expired_token', [552003]);
  });

  it('rejects a disabled account with a correct code (50057)', async () => {
    await startApp();
    const { token, code } = await oobChallenge();
    const user = ctx.app.store.users.findBySignInName(OTP_USER)!;
    ctx.app.store.users.update(user.id, { accountEnabled: false });
    expectError(await tokenOob(token, code), 'invalid_grant', [50057]);
  });

  it('refuses a sign-in token and garbage at the continuation_token grant', async () => {
    await startApp();
    const init = await initiate(ALICE);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    const signIn = await post(TOKEN_PATH, {
      client_id: SPA,
      grant_type: 'continuation_token',
      continuation_token: token,
      scope: SCOPE,
    });
    expectError(signIn, 'invalid_request', [90100]);
    const garbage = await post(TOKEN_PATH, {
      client_id: SPA,
      grant_type: 'continuation_token',
      continuation_token: 'x',
      scope: SCOPE,
    });
    expectError(garbage, 'invalid_grant', [55200]);
  });
});

describe('code sender', () => {
  const failing: CodeSender = {
    send: () => Promise.resolve({ delivered: false, reason: 'smtp down' }),
  };
  const failingWithCode: CodeSender = {
    send: () => Promise.resolve({ delivered: false, reason: 'receiver down', errorCode: 1003002 }),
  };
  const throwing: CodeSender = { send: () => Promise.reject(new Error('network down')) };
  const BASE_TEXT = 'AADSTS1100001: Non-retryable error has occurred.';

  for (const [label, sender, text] of [
    ['reports delivered:false', failing, BASE_TEXT],
    [
      'reports delivered:false with an extension error code',
      failingWithCode,
      `${BASE_TEXT} Custom extension error 1003002.`,
    ],
    ['throws', throwing, BASE_TEXT],
  ] as const) {
    it(`answers codeSendFailed when the sender ${label}`, async () => {
      await startApp({}, { codeSender: sender });
      const init = await initiate(OTP_USER);
      const token = (init.json() as { continuation_token: string }).continuation_token;
      const res = await post(
        CHALLENGE_PATH,
        { client_id: SPA, continuation_token: token, challenge_type: ALL_TYPES },
        { 'client-request-id': 'req-9' },
      );
      const body = expectError(res, 'server_error', [1100001], { description: text });
      expect(body.correlation_id).toBe('req-9');
      expect(await outbox(OTP_USER)).toEqual([]);
    });
  }

  it('keeps the earlier code valid when a resend fails to send', async () => {
    const sent: string[] = [];
    const sender: CodeSender = {
      send: (req) => {
        if (sent.length > 0) return Promise.resolve({ delivered: false, reason: 'smtp down' });
        sent.push(req.code);
        return Promise.resolve({ delivered: true });
      },
    };
    await startApp({}, { codeSender: sender });
    const init = await initiate(OTP_USER);
    const first = await challenge(
      (init.json() as { continuation_token: string }).continuation_token,
    );
    expect(first.statusCode).toBe(200);
    const token = (first.json() as { continuation_token: string }).continuation_token;
    expectError(await challenge(token), 'server_error', [1100001]);
    await expectTokens(await tokenOob(token, sent[0]!), OTP_USER);
  });

  it('passes the Accept-Language primary tag to the sender', async () => {
    const seen: CodeDeliveryRequest[] = [];
    const sender: CodeSender = {
      send: (req) => {
        seen.push(req);
        return Promise.resolve({ delivered: true });
      },
    };
    await startApp({}, { codeSender: sender });
    const init = await initiate(OTP_USER);
    const token = (init.json() as { continuation_token: string }).continuation_token;
    const res = await challenge(token, ALL_TYPES, { 'accept-language': 'fr-FR,fr;q=0.9' });
    expect(res.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      requestType: 'signIn',
      surface: 'native',
      to: OTP_USER,
      clientId: SPA,
      locale: 'fr-FR',
    });
  });
});

describe('grant lookup', () => {
  it('does not resolve inherited property names as grant types', async () => {
    await startApp();
    for (const grant of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const res = await post(TOKEN_PATH, { client_id: SPA, grant_type: grant });
      expectError(res, 'unsupported_grant_type', [70003]);
    }
  });
});

describe('flag off', () => {
  it('serves no native-auth routes and no extra grants', async () => {
    ctx = await buildTestApp();
    const paths = [
      INITIATE_PATH,
      CHALLENGE_PATH,
      ...['signup/v1.0/start', 'signup/v1.0/challenge', 'signup/v1.0/continue'].map(
        (s) => `/${T}/${s}`,
      ),
      ...['start', 'challenge', 'continue', 'submit', 'poll_completion'].map(
        (s) => `/${T}/resetpassword/v1.0/${s}`,
      ),
    ];
    for (const path of paths) {
      const res = await post(path, {
        client_id: SPA,
        username: ALICE,
        challenge_type: ALL_TYPES,
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
    }
    // The GETs under the two new segments are JSON 404s too, not the SPA shell.
    for (const url of [`/${T}/signup/v1.0/start`, `/${T}/resetpassword/x`]) {
      const res = await ctx.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
    }
    for (const grant of ['password', 'oob', 'continuation_token']) {
      const res = await post(TOKEN_PATH, {
        client_id: SPA,
        grant_type: grant,
        continuation_token: 'x',
        password: 'x',
        oob: 'x',
        scope: SCOPE,
      });
      expectError(res, 'unsupported_grant_type', [70003]);
    }
  });

  it('still serves an empty outbox', async () => {
    ctx = await buildTestApp();
    const res = await ctx.inject({ method: 'GET', url: '/admin/api/outbox' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ value: [] });
  });
});
