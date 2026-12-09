import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { CodeDeliveryRequest, CodeSender } from '../../src/identity/codeDelivery.js';
import { hashPassword } from '../../src/store/hashing.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for native-authentication sign-up and password reset (spec 2026-12-05_40-external-id-native-auth):
 * `/signup/v1.0/{start,challenge,continue}`, `/resetpassword/v1.0/{start,challenge,continue,submit,
 * poll_completion}` and the `continuation_token` grant on `/token`, driven in-process with the
 * exact request fields a native-auth web client sends (form POST, `client_id` first,
 * `challenge_type=password oob redirect`, `attributes` as a JSON object string with string values,
 * custom attributes by `extension_<appId>_<Name>` wire name).
 */

const T = TEST_TENANT_ID;
const SU = `/${T}/signup/v1.0`;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const KEYS_PATH = `/${T}/discovery/v2.0/keys`;
const RP = `/${T}/resetpassword/v1.0`;

// Ids from entra-local.directory.example.json.
const SPA = 'cccccccc-1111-0000-0000-000000000002'; // in the sign-up flow
const MOBILE = 'cccccccc-1111-0000-0000-000000000003'; // in no flow: the default flow applies
const DAEMON = 'cccccccc-1111-0000-0000-000000000004'; // confidential
const UNKNOWN_GUID = 'cccccccc-1111-0000-0000-00000000ffff'; // well-formed, not registered
const DOMAIN = 'example.onmicrosoft.com';
const EXT = 'extension_dddddddd111100000000000000000001_';
const COMPANY = `${EXT}Company`;
const POINTS = `${EXT}LoyaltyPoints`;
const TERMS = `${EXT}AcceptedTerms`;

const SCOPE = 'openid profile offline_access';
const ALL_TYPES = 'password oob redirect';
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

const ADA = 'ada@example.dev'; // seeded by the directory file, with a password and a userName identity
const ADA_NAME = 'ada';
const PASSWORD = SEED.userPassword;
const NEW_PASSWORD = `${SEED.userPassword}-new`;
const NEW_EMAIL = 'ann.lee@example.dev';
const WEAK_PASSWORD = SEED.userPassword.toLowerCase().replace(/[^a-z0-9]/g, '');
const LONG_PASSWORD = SEED.userPassword.padEnd(257, 'a');

const FULL_ATTRIBUTES = {
  givenName: 'Ann',
  surname: 'Lee',
  [COMPANY]: 'Acme',
  [POINTS]: '12',
  [TERMS]: 'true',
};

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

let ctx: TestApp;

beforeEach(() => {
  vi.useRealTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

/** The example directory, with the sign-up flow collecting every attribute the tests use. */
function directoryDoc(): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: { attributes: string[] }[];
  };
  doc.userFlows[0]!.attributes = [
    'givenName',
    'surname',
    'Company',
    'LoyaltyPoints',
    'AcceptedTerms',
  ];
  return doc as unknown as Record<string, unknown>;
}

/** A native-auth app with sign-up, reset and password mode on (override to switch any off). */
async function startApp(
  overrides: Parameters<typeof buildTestApp>[0] = {},
  options: Parameters<typeof buildTestApp>[1] = {},
): Promise<void> {
  ctx = await buildTestApp(
    {
      nativeAuth: true,
      selfServiceSignUp: true,
      requirePassword: true,
      passwordReset: true,
      seedFile: 'test-directory.json',
      directory: parseDirectory(directoryDoc(), 'test-directory.json'),
      ...overrides,
    },
    options,
  );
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

type Res = Awaited<ReturnType<typeof post>>;
type Fields = Record<string, string>;

const jsonOf = (res: Res): Record<string, unknown> => res.json() as Record<string, unknown>;
const tokenOf = (res: Res): string => jsonOf(res).continuation_token as string;
const attrs = (o: Record<string, unknown>): string => JSON.stringify(o);

const suStart = (username: string, extra: Fields = {}, client = SPA, types = ALL_TYPES) =>
  post(`${SU}/start`, { client_id: client, username, challenge_type: types, ...extra });

const suChallenge = (token: string, client = SPA, types = ALL_TYPES, headers = {}) =>
  post(
    `${SU}/challenge`,
    { client_id: client, continuation_token: token, challenge_type: types },
    headers,
  );

const suContinue = (token: string, extra: Fields, client = SPA) =>
  post(`${SU}/continue`, { client_id: client, continuation_token: token, ...extra });

const suOob = (token: string, oob: string, client = SPA) =>
  suContinue(token, { grant_type: 'oob', oob }, client);
const suPassword = (token: string, password: string, client = SPA) =>
  suContinue(token, { grant_type: 'password', password }, client);
const suAttributes = (token: string, a: Record<string, unknown>, client = SPA) =>
  suContinue(token, { grant_type: 'attributes', attributes: attrs(a) }, client);

const rpStart = (username: string, extra: Fields = {}, client = SPA, types = ALL_TYPES) =>
  post(`${RP}/start`, { client_id: client, username, challenge_type: types, ...extra });

const rpChallenge = (token: string, client = SPA, types = ALL_TYPES, headers = {}) =>
  post(
    `${RP}/challenge`,
    { client_id: client, continuation_token: token, challenge_type: types },
    headers,
  );

const rpContinue = (token: string, extra: Fields, client = SPA) =>
  post(`${RP}/continue`, { client_id: client, continuation_token: token, ...extra });

const rpOob = (token: string, oob: string, client = SPA) =>
  rpContinue(token, { grant_type: 'oob', oob }, client);

const rpSubmit = (token: string, newPassword: string, client = SPA) =>
  post(`${RP}/submit`, { client_id: client, continuation_token: token, new_password: newPassword });

const rpPoll = (token: string, client = SPA) =>
  post(`${RP}/poll_completion`, { client_id: client, continuation_token: token });

const tokenContinuation = (token: string, extra: Fields = {}, client = SPA, scope = SCOPE) =>
  post(TOKEN_PATH, {
    client_id: client,
    continuation_token: token,
    grant_type: 'continuation_token',
    scope,
    ...extra,
  });

const initiate = (username: string, client = SPA) =>
  post(INITIATE_PATH, { client_id: client, username, challenge_type: ALL_TYPES });

const tokenPassword = (token: string, password: string, client = SPA) =>
  post(TOKEN_PATH, {
    client_id: client,
    continuation_token: token,
    grant_type: 'password',
    password,
    scope: SCOPE,
  });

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

/** The newest code sent to `to`. */
async function lastCode(to: string): Promise<string> {
  const [entry] = await outbox(to);
  if (!entry) throw new Error(`no code was sent to ${to}`);
  return entry.code;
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

/** Assert the canonical native-auth error: 400 with the full field set (plus `extraKeys`). */
function expectError(
  res: Res,
  error: string,
  codes: number[],
  extra: { suberror?: string; extraKeys?: string[]; description?: string | RegExp } = {},
): Record<string, unknown> {
  expect(res.statusCode).toBe(400);
  expect(res.headers['content-type']).toContain('application/json');
  expect(res.headers['cache-control']).toBe('no-store');
  const body = jsonOf(res);
  expect(Object.keys(body).sort()).toEqual(
    [...ERROR_KEYS, ...(extra.suberror ? ['suberror'] : []), ...(extra.extraKeys ?? [])].sort(),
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

const NEXT_TOKEN = ['continuation_token'];
const NEXT_TOKEN_AND_ATTRIBUTES = ['continuation_token', 'required_attributes'];

async function jwks(): Promise<ReturnType<typeof createLocalJWKSet>> {
  const res = await ctx.inject({ method: 'GET', url: KEYS_PATH });
  return createLocalJWKSet(JSON.parse(res.body) as JSONWebKeySet);
}

/** Assert a token response and verify both JWTs against the JWKS. */
async function expectTokens(
  res: Res,
  upn: string,
  opts: { client?: string; refresh?: boolean; scope?: string } = {},
): Promise<Record<string, unknown>> {
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  const body = jsonOf(res);
  expect(body.token_type).toBe('Bearer');
  expect(body.scope).toBe(opts.scope ?? SCOPE);
  expect(typeof body.refresh_token === 'string').toBe(opts.refresh ?? true);
  const set = await jwks();
  const id = await jwtVerify(body.id_token as string, set);
  expect(id.payload.iss).toBe(ctx.config.issuer);
  expect(id.payload.aud).toBe(opts.client ?? SPA);
  expect(id.payload.tid).toBe(T);
  expect(id.payload.preferred_username).toBe(upn);
  const access = await jwtVerify(body.access_token as string, set);
  expect(access.payload.iss).toBe(ctx.config.issuer);
  return body;
}

/** Start and challenge a sign-up, returning the `oob` token and the code that was sent. */
async function startToOob(
  email: string,
  extra: Fields = {},
  client = SPA,
): Promise<{ token: string; code: string }> {
  const started = await suStart(email, extra, client);
  expect(started.statusCode).toBe(200);
  const challenged = await suChallenge(tokenOf(started), client);
  expect(challenged.statusCode).toBe(200);
  return { token: tokenOf(challenged), code: await lastCode(email) };
}

/** Run the whole order a native client follows to a `completed` token; returns it. */
async function signUp(
  email: string,
  opts: { password?: string; attributes?: Record<string, unknown>; client?: string } = {},
): Promise<string> {
  const client = opts.client ?? SPA;
  const { token, code } = await startToOob(email, {}, client);
  const needPassword = await suOob(token, code, client);
  const needAttributes = await suPassword(tokenOf(needPassword), opts.password ?? PASSWORD, client);
  const done = await suAttributes(
    tokenOf(needAttributes),
    opts.attributes ?? FULL_ATTRIBUTES,
    client,
  );
  expect(done.statusCode).toBe(200);
  return tokenOf(done);
}

describe('sign-up: SU-A happy path (the order a native web client follows)', () => {
  it('start, challenge, code, credential_required, password, attributes, then signs in', async () => {
    await startApp();

    // start: only a continuation token.
    const started = await suStart(NEW_EMAIL);
    expect(started.statusCode).toBe(200);
    expect(started.headers['cache-control']).toBe('no-store');
    expect(Object.keys(jsonOf(started))).toEqual(['continuation_token']);

    // challenge: the oob body, code_length 8, 300 s resend interval.
    const challenged = await suChallenge(tokenOf(started));
    expect(challenged.statusCode).toBe(200);
    const oobBody = jsonOf(challenged);
    expect(Object.keys(oobBody).sort()).toEqual([
      'binding_method',
      'challenge_channel',
      'challenge_target_label',
      'challenge_type',
      'code_length',
      'continuation_token',
      'interval',
    ]);
    expect(oobBody).toMatchObject({
      challenge_type: 'oob',
      binding_method: 'prompt',
      challenge_target_label: 'a***e@ex**p**.dev',
      challenge_channel: 'email',
      code_length: 8,
      interval: 300,
    });
    const sent = await outbox(NEW_EMAIL);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      requestType: 'signUp',
      surface: 'native',
      clientId: SPA,
      to: NEW_EMAIL,
      channel: 'email',
    });
    expect(sent[0]!.code).toMatch(/^\d{8}$/);

    // code accepted: no password yet, so credential_required with the token to continue with.
    const needPassword = expectError(
      await suOob(oobBody.continuation_token as string, sent[0]!.code),
      'credential_required',
      [55103],
      { extraKeys: NEXT_TOKEN },
    );

    // The password goes straight to /continue with the error's token (no /challenge in between).
    const needAttributes = expectError(
      await suPassword(needPassword.continuation_token as string, PASSWORD),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    expect(needAttributes.required_attributes).toEqual([
      { name: 'givenName', type: 'string', required: true },
      { name: 'surname', type: 'string', required: true },
      { name: COMPANY, type: 'string', required: true },
      { name: POINTS, type: 'int', required: true },
      { name: TERMS, type: 'boolean', required: true },
    ]);

    // Some attributes first (string-typed values, a boolean as "true"): the rest are asked for.
    const { [POINTS]: _points, ...first } = FULL_ATTRIBUTES;
    void _points;
    const stillNeeded = expectError(
      await suAttributes(needAttributes.continuation_token as string, first),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    expect(stillNeeded.required_attributes).toEqual([
      { name: POINTS, type: 'int', required: true },
    ]);

    const done = await suAttributes(stillNeeded.continuation_token as string, { [POINTS]: '12' });
    expect(done.statusCode).toBe(200);
    expect(Object.keys(jsonOf(done))).toEqual(['continuation_token']);

    // The account exists with the collected data.
    const user = ctx.app.store.users.findByEmail(NEW_EMAIL)!;
    expect(user).toMatchObject({
      userPrincipalName: NEW_EMAIL,
      mail: NEW_EMAIL,
      givenName: 'Ann',
      surname: 'Lee',
      displayName: 'Ann Lee',
      accountEnabled: true,
      hasPassword: true,
      customAttributes: { Company: 'Acme', LoyaltyPoints: 12, AcceptedTerms: true },
    });
    expect(ctx.app.store.users.listIdentities(user.id)).toEqual([
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: NEW_EMAIL },
    ]);
    expect(ctx.app.store.users.verifyPassword(user.id, PASSWORD)).toBe(true);

    // The continuation_token grant signs the new user in.
    const body = await expectTokens(await tokenContinuation(tokenOf(done)), NEW_EMAIL);
    expect(Object.keys(body).sort()).toEqual(
      [
        'access_token',
        'client_info',
        'expires_in',
        'ext_expires_in',
        'id_token',
        'refresh_token',
        'scope',
        'token_type',
      ].sort(),
    );
    const id = await jwtVerify(body.id_token as string, await jwks());
    expect(id.payload.oid).toBe(user.id);

    // Later native sign-in with the chosen password.
    const init = await initiate(NEW_EMAIL);
    const chal = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: tokenOf(init),
      challenge_type: ALL_TYPES,
    });
    expect(jsonOf(chal).challenge_type).toBe('password');
    await expectTokens(await tokenPassword(tokenOf(chal), PASSWORD), NEW_EMAIL);
    expectError(await tokenPassword(tokenOf(chal), `${PASSWORD}-wrong`), 'invalid_grant', [50126]);
  });

  it('stores only a scrypt hash of the password', async () => {
    await startApp();
    await signUp(NEW_EMAIL);
    const row = ctx.app.store.db
      .prepare('SELECT password_hash FROM users WHERE user_principal_name = ?')
      .get(NEW_EMAIL) as { password_hash: string };
    expect(row.password_hash).toMatch(/^scrypt\$/);
    expect(row.password_hash).not.toContain(PASSWORD);
  });

  it('refreshes the session of the signed-up user', async () => {
    await startApp();
    const completed = await signUp(NEW_EMAIL);
    const body = jsonOf(await tokenContinuation(completed));
    const refreshed = await post(TOKEN_PATH, {
      client_id: SPA,
      grant_type: 'refresh_token',
      refresh_token: body.refresh_token as string,
      scope: SCOPE,
    });
    expect(refreshed.statusCode).toBe(200);
  });
});

describe('sign-up and reset: a code that was accepted is not accepted again', () => {
  it('a replayed sign-up code is invalid_oob_value', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL);
    expectError(await suOob(token, code), 'credential_required', [55103], {
      extraKeys: NEXT_TOKEN,
    });
    expectError(await suOob(token, code), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
  });

  it('a replayed reset code is invalid_oob_value', async () => {
    await startApp();
    const { token, code } = await resetToOob(ADA, ADA);
    expect((await rpOob(token, code)).statusCode).toBe(200);
    expectError(await rpOob(token, code), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
  });
});

describe('sign-up: resend, retries and the other step order', () => {
  it('SU-B: a resend sends a new code, and only the newest token and code work together', async () => {
    await startApp();
    const started = await suStart(NEW_EMAIL);
    const first = await suChallenge(tokenOf(started));
    const firstCode = await lastCode(NEW_EMAIL);
    const second = await suChallenge(tokenOf(first));
    const secondCode = await lastCode(NEW_EMAIL);
    expect((await outbox(NEW_EMAIL)).length).toBe(2);
    expect(secondCode).not.toBe(firstCode);
    expect(jsonOf(second).challenge_type).toBe('oob');

    expectError(await suOob(tokenOf(second), firstCode), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    // The first token with the first code is refused too: the resend invalidated that code.
    expectError(await suOob(tokenOf(first), firstCode), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    expectError(await suOob(tokenOf(second), secondCode), 'credential_required', [55103], {
      extraKeys: NEXT_TOKEN,
    });
  });

  it('SU-C: retries the same token after a wrong code, a short password and bad attributes', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL);

    // Wrong code, then the right one with the same token.
    expectError(await suOob(token, '00000000'), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    const needPassword = expectError(await suOob(token, code), 'credential_required', [55103], {
      extraKeys: NEXT_TOKEN,
    });

    // Short password, then a good one with the same token.
    const pwToken = needPassword.continuation_token as string;
    expectError(await suPassword(pwToken, 'short'), 'invalid_grant', [399246], {
      suberror: 'password_too_short',
    });
    const needAttributes = expectError(
      await suPassword(pwToken, PASSWORD),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );

    // Invalid attributes: the error carries a token to retry with, and names the wire names.
    const attrToken = needAttributes.continuation_token as string;
    const invalid = expectError(
      await suAttributes(attrToken, { ...FULL_ATTRIBUTES, [POINTS]: 'many', [TERMS]: 'maybe' }),
      'invalid_grant',
      [55107],
      {
        suberror: 'attribute_validation_failed',
        extraKeys: ['continuation_token', 'invalid_attributes'],
      },
    );
    expect(invalid.invalid_attributes).toEqual([{ name: POINTS }, { name: TERMS }]);
    const retried = await suAttributes(invalid.continuation_token as string, FULL_ATTRIBUTES);
    expect(retried.statusCode).toBe(200);
    // The account exists now: the same attributes token is a replay.
    expectError(await suAttributes(attrToken, FULL_ATTRIBUTES), 'user_already_exists', [1003037]);
  });

  it('SU-D: asking /challenge for the password step after credential_required works too', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL);
    const needPassword = jsonOf(await suOob(token, code));
    const challenged = await suChallenge(needPassword.continuation_token as string);
    expect(challenged.statusCode).toBe(200);
    expect(Object.keys(jsonOf(challenged)).sort()).toEqual([
      'challenge_type',
      'continuation_token',
    ]);
    expect(jsonOf(challenged).challenge_type).toBe('password');
    expectError(await suPassword(tokenOf(challenged), PASSWORD), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
  });
});

describe('sign-up: data given at start', () => {
  it('validates attributes at start: malformed, unknown and wrong-typed', async () => {
    await startApp();
    expectError(await suStart(NEW_EMAIL, { attributes: '[1]' }), 'invalid_request', [900144], {
      description: /JSON object/,
    });
    expectError(await suStart(NEW_EMAIL, { attributes: 'nope' }), 'invalid_request', [900144], {
      description: /JSON object/,
    });
    // An unknown key is ignored; only the wrong-typed collected attribute is reported.
    const unknown = expectError(
      await suStart(NEW_EMAIL, { attributes: attrs({ foo: 'x', [POINTS]: 'abc' }) }),
      'invalid_grant',
      [55107],
      { suberror: 'attribute_validation_failed', extraKeys: ['invalid_attributes'] },
    );
    expect(unknown.invalid_attributes).toEqual([{ name: POINTS }]);
  });

  it('validates the password at start', async () => {
    await startApp();
    expectError(await suStart(NEW_EMAIL, { password: 'short' }), 'invalid_grant', [399246], {
      suberror: 'password_too_short',
    });
  });

  it('reports a too-long and a too-weak password at start and at the password grant', async () => {
    await startApp();
    expectError(await suStart(NEW_EMAIL, { password: LONG_PASSWORD }), 'invalid_grant', [399246], {
      suberror: 'password_too_long',
    });
    expectError(await suStart(NEW_EMAIL, { password: WEAK_PASSWORD }), 'invalid_grant', [399246], {
      suberror: 'password_too_weak',
    });
    const { token, code } = await startToOob(NEW_EMAIL);
    const needPassword = expectError(await suOob(token, code), 'credential_required', [55103], {
      extraKeys: NEXT_TOKEN,
    });
    const pwToken = needPassword.continuation_token as string;
    expectError(await suPassword(pwToken, LONG_PASSWORD), 'invalid_grant', [399246], {
      suberror: 'password_too_long',
    });
    expectError(await suPassword(pwToken, WEAK_PASSWORD), 'invalid_grant', [399246], {
      suberror: 'password_too_weak',
    });
    // The same token still works with a compliant password.
    expectError(await suPassword(pwToken, PASSWORD), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
  });

  it('carries an early password and attributes: the code finishes the sign-up', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, {
      password: PASSWORD,
      attributes: attrs(FULL_ATTRIBUTES),
    });
    const done = await suOob(token, code);
    expect(done.statusCode).toBe(200);
    const user = ctx.app.store.users.findByEmail(NEW_EMAIL)!;
    expect(user.customAttributes).toEqual({
      Company: 'Acme',
      LoyaltyPoints: 12,
      AcceptedTerms: true,
    });
    expect(ctx.app.store.users.verifyPassword(user.id, PASSWORD)).toBe(true);
    await expectTokens(await tokenContinuation(tokenOf(done)), NEW_EMAIL);
  });

  it('asks only for what an early attribute set still lacks', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, {
      password: PASSWORD,
      attributes: attrs({ givenName: 'Ann', surname: 'Lee' }),
    });
    const body = expectError(await suOob(token, code), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
    expect((body.required_attributes as { name: string }[]).map((a) => a.name)).toEqual([
      COMPANY,
      POINTS,
      TERMS,
    ]);
  });

  it('counts an empty int64 or boolean as missing, not invalid', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, { password: PASSWORD });
    const needAttributes = await suOob(token, code);
    const body = expectError(
      await suAttributes(tokenOf(needAttributes), {
        ...FULL_ATTRIBUTES,
        [POINTS]: '',
        [TERMS]: '',
      }),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    expect((body.required_attributes as { name: string }[]).map((a) => a.name)).toEqual([
      POINTS,
      TERMS,
    ]);
  });

  it('refuses an int64 that would lose precision', async () => {
    await startApp();
    expectError(
      await suStart(NEW_EMAIL, { attributes: attrs({ [POINTS]: '9007199254740993' }) }),
      'invalid_grant',
      [55107],
      { suberror: 'attribute_validation_failed', extraKeys: ['invalid_attributes'] },
    );
  });

  it('counts an empty value and a false consent as missing', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, { password: PASSWORD });
    const needAttributes = await suOob(token, code);
    const body = expectError(
      await suAttributes(tokenOf(needAttributes), {
        ...FULL_ATTRIBUTES,
        givenName: '',
        [TERMS]: 'false',
      }),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    expect((body.required_attributes as { name: string }[]).map((a) => a.name)).toEqual([
      'givenName',
      TERMS,
    ]);
  });
});

describe('sign-up: existing users, invalid addresses, replay', () => {
  it('refuses an address that is already a user (any case), mail or identity', async () => {
    await startApp();
    expectError(await suStart(ADA), 'user_already_exists', [1003037]);
    expectError(await suStart('ADA@Example.Dev'), 'user_already_exists', [1003037]);
    const grace = ctx.app.store.users.getByUpn('grace@example.dev')!;
    ctx.app.store.users.replaceIdentities(grace.id, [
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: 'alias@example.dev' },
    ]);
    expectError(await suStart('alias@example.dev'), 'user_already_exists', [1003037]);
  });

  it('refuses invalid addresses with 90100 and an empty username as missing', async () => {
    await startApp();
    for (const bad of ['not-an-email', 'a@b', ADA_NAME, 'a b@c.dev', '   ']) {
      expectError(await suStart(bad), 'invalid_request', [90100], { description: /username/ });
    }
    expectError(await suStart(''), 'invalid_request', [900144]);
  });

  it('trims and lower-cases the address', async () => {
    await startApp();
    const started = await suStart('  Ann.Lee@Example.DEV ');
    expect((await suChallenge(tokenOf(started))).statusCode).toBe(200);
    const [sent] = await outbox(NEW_EMAIL);
    expect(sent!.to).toBe(NEW_EMAIL);
    expect(sent!.code).toMatch(/^\d{8}$/);
  });

  it('refuses a replayed final step (the code is spent) and creates no second user', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, {
      password: PASSWORD,
      attributes: attrs(FULL_ATTRIBUTES),
    });
    expect((await suOob(token, code)).statusCode).toBe(200);
    const before = ctx.app.store.users.count();
    expectError(await suOob(token, code), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    expect(ctx.app.store.users.count()).toBe(before);
  });

  it('answers user_already_exists when the address was taken between start and the end', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, {
      password: PASSWORD,
      attributes: attrs(FULL_ATTRIBUTES),
    });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: NEW_EMAIL,
      displayName: 'Taken',
    });
    expectError(await suOob(token, code), 'user_already_exists', [1003037]);
  });
});

describe('sign-up: flows and password mode', () => {
  it('uses the default flow (given name and surname) for an app in no flow', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL, {}, MOBILE);
    const needPassword = jsonOf(await suOob(token, code, MOBILE));
    const needAttributes = expectError(
      await suPassword(needPassword.continuation_token as string, PASSWORD, MOBILE),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    expect(needAttributes.required_attributes).toEqual([
      { name: 'givenName', type: 'string', required: true },
      { name: 'surname', type: 'string', required: true },
    ]);
    const done = await suAttributes(
      needAttributes.continuation_token as string,
      { givenName: 'Ann', surname: 'Lee' },
      MOBILE,
    );
    expect(done.statusCode).toBe(200);
    expect(ctx.app.store.users.findByEmail(NEW_EMAIL)).toMatchObject({
      givenName: 'Ann',
      surname: 'Lee',
      displayName: 'Ann Lee',
      customAttributes: {},
    });
    await expectTokens(await tokenContinuation(tokenOf(done), {}, MOBILE), NEW_EMAIL, {
      client: MOBILE,
    });
  });

  it('ignores a custom attribute the default flow does not collect', async () => {
    await startApp();
    const started = await suStart(NEW_EMAIL, { attributes: attrs({ [COMPANY]: 'Acme' }) }, MOBILE);
    expect(started.statusCode).toBe(200);
    expect(Object.keys(jsonOf(started))).toEqual(['continuation_token']);
  });

  it('without REQUIRE_PASSWORD there is no credential_required and the account has no password', async () => {
    await startApp({ requirePassword: false });
    const { token, code } = await startToOob(NEW_EMAIL);
    const body = expectError(await suOob(token, code), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
    const done = await suAttributes(body.continuation_token as string, FULL_ATTRIBUTES);
    expect(done.statusCode).toBe(200);
    expect(ctx.app.store.users.findByEmail(NEW_EMAIL)!.hasPassword).toBe(false);
    await expectTokens(await tokenContinuation(tokenOf(done)), NEW_EMAIL);
  });

  it('without REQUIRE_PASSWORD an early password is still accepted and kept', async () => {
    await startApp({ requirePassword: false });
    const { token, code } = await startToOob(NEW_EMAIL, { password: PASSWORD });
    const body = expectError(await suOob(token, code), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
    await suAttributes(body.continuation_token as string, FULL_ATTRIBUTES);
    const user = ctx.app.store.users.findByEmail(NEW_EMAIL)!;
    expect(ctx.app.store.users.verifyPassword(user.id, PASSWORD)).toBe(true);
  });
});

describe('sign-up: an app on an emailOtp flow never collects a password', () => {
  async function startOtpApp(): Promise<void> {
    const doc = directoryDoc() as { userFlows: { signInMethod?: string }[] };
    doc.userFlows[0]!.signInMethod = 'emailOtp';
    await startApp({ directory: parseDirectory(doc, 'test-directory.json') });
  }

  it('does not ask for a password with REQUIRE_PASSWORD on, and the account has none', async () => {
    await startOtpApp();
    const { token, code } = await startToOob(NEW_EMAIL);
    const body = expectError(await suOob(token, code), 'attributes_required', [55106], {
      extraKeys: NEXT_TOKEN_AND_ATTRIBUTES,
    });
    const done = await suAttributes(body.continuation_token as string, FULL_ATTRIBUTES);
    expect(done.statusCode).toBe(200);
    expect(ctx.app.store.users.findByEmail(NEW_EMAIL)!.hasPassword).toBe(false);
    await expectTokens(await tokenContinuation(tokenOf(done)), NEW_EMAIL);
  });

  it('accepts a client that offers only oob, and ignores a password sent at start', async () => {
    await startOtpApp();
    const started = await suStart(NEW_EMAIL, { password: PASSWORD }, SPA, 'oob redirect');
    expect(started.statusCode).toBe(200);
    const challenged = await suChallenge(tokenOf(started), SPA, 'oob redirect');
    expect(jsonOf(challenged).challenge_type).toBe('oob');
    const body = expectError(
      await suOob(tokenOf(challenged), await lastCode(NEW_EMAIL)),
      'attributes_required',
      [55106],
      { extraKeys: NEXT_TOKEN_AND_ATTRIBUTES },
    );
    await suAttributes(body.continuation_token as string, FULL_ATTRIBUTES);
    expect(ctx.app.store.users.findByEmail(NEW_EMAIL)!.hasPassword).toBe(false);
  });
});

describe('sign-up: gating', () => {
  it('answers redirect from start when SELF_SERVICE_SIGNUP is off', async () => {
    await startApp({ selfServiceSignUp: false });
    const res = await suStart(NEW_EMAIL);
    expect(res.statusCode).toBe(200);
    expect(jsonOf(res)).toEqual({ challenge_type: 'redirect' });
    expect(await outbox(NEW_EMAIL)).toEqual([]);
  });

  it('answers redirect from start when the client lacks oob, or password in password mode', async () => {
    await startApp();
    expect(jsonOf(await suStart(NEW_EMAIL, {}, SPA, 'password redirect'))).toEqual({
      challenge_type: 'redirect',
    });
    expect(jsonOf(await suStart(NEW_EMAIL, {}, SPA, 'oob redirect'))).toEqual({
      challenge_type: 'redirect',
    });
    await ctx.close();
    await startApp({ requirePassword: false });
    expect(jsonOf(await suStart(NEW_EMAIL, {}, SPA, 'oob redirect'))).toHaveProperty(
      'continuation_token',
    );
  });

  it('answers redirect from challenge when the client does not offer the method', async () => {
    await startApp();
    const started = await suStart(NEW_EMAIL);
    expect(jsonOf(await suChallenge(tokenOf(started), SPA, 'password redirect'))).toEqual({
      challenge_type: 'redirect',
    });
    expect(await outbox(NEW_EMAIL)).toEqual([]);

    const { token, code } = await startToOob(NEW_EMAIL);
    const needPassword = jsonOf(await suOob(token, code));
    expect(
      jsonOf(await suChallenge(needPassword.continuation_token as string, SPA, 'oob redirect')),
    ).toEqual({ challenge_type: 'redirect' });
  });

  it('requires challenge_type with redirect at start and challenge', async () => {
    await startApp();
    expectError(
      await post(`${SU}/start`, { client_id: SPA, username: NEW_EMAIL }),
      'invalid_request',
      [900144],
      { description: /challenge_type/ },
    );
    expectError(await suStart(NEW_EMAIL, {}, SPA, 'password oob'), 'invalid_request', [901007], {
      description: /redirect/,
    });
    const started = await suStart(NEW_EMAIL);
    expectError(await suChallenge(tokenOf(started), SPA, 'oob'), 'invalid_request', [901007], {
      description: /redirect/,
    });
    expectError(
      await suChallenge(tokenOf(started), SPA, 'password magic redirect'),
      'invalid_request',
      [90100],
      { description: /unsupported challenge type/ },
    );
  });
});

describe('sign-up: wrong steps, flows, clients and tokens', () => {
  it('refuses a step the token is not at (90100)', async () => {
    await startApp();
    const startedToken = tokenOf(await suStart(NEW_EMAIL));
    expectError(await suOob(startedToken, '12345678'), 'invalid_request', [90100]);
    expectError(await suPassword(startedToken, PASSWORD), 'invalid_request', [90100]);
    expectError(await suAttributes(startedToken, FULL_ATTRIBUTES), 'invalid_request', [90100]);

    const { token, code } = await startToOob(NEW_EMAIL);
    expectError(await suPassword(token, PASSWORD), 'invalid_request', [90100]);
    expectError(await suAttributes(token, FULL_ATTRIBUTES), 'invalid_request', [90100]);
    const needPassword = expectError(await suOob(token, code), 'credential_required', [55103], {
      extraKeys: NEXT_TOKEN,
    });
    const pwToken = needPassword.continuation_token as string;
    expectError(await suOob(pwToken, code), 'invalid_request', [90100]);
    expectError(await suAttributes(pwToken, FULL_ATTRIBUTES), 'invalid_request', [90100]);

    // A completed sign-up is not a step of /challenge or /continue.
    const completed = await signUp('other.person@example.dev');
    expectError(await suChallenge(completed), 'invalid_request', [90100]);
    expectError(await suOob(completed, '12345678'), 'invalid_request', [90100]);
  });

  it('keeps the flows apart (90100)', async () => {
    await startApp();
    const signIn = tokenOf(await initiate(ADA));
    expectError(await suChallenge(signIn), 'invalid_request', [90100]);
    expectError(await suOob(signIn, '12345678'), 'invalid_request', [90100]);

    // A sign-up token is not a sign-in token.
    const started = tokenOf(await suStart(NEW_EMAIL));
    expectError(
      await post(CHALLENGE_PATH, {
        client_id: SPA,
        continuation_token: started,
        challenge_type: ALL_TYPES,
      }),
      'invalid_request',
      [90100],
    );
    expectError(await tokenPassword(started, PASSWORD), 'invalid_request', [90100]);
  });

  it('answers invalid_grant for an unsupported grant, and missing parameters with 900144', async () => {
    await startApp();
    const { token, code } = await startToOob(NEW_EMAIL);
    expectError(await suContinue(token, { grant_type: 'foo' }), 'invalid_grant', [70003]);
    expectError(await suContinue(token, {}), 'invalid_request', [900144], {
      description: /grant_type/,
    });
    expectError(await suContinue(token, { grant_type: 'oob' }), 'invalid_request', [900144], {
      description: /'oob'/,
    });
    expectError(
      await post(`${SU}/continue`, { client_id: SPA, grant_type: 'oob', oob: '1' }),
      'invalid_request',
      [900144],
      { description: /continuation_token/ },
    );
    expectError(
      await post(`${SU}/challenge`, { client_id: SPA, challenge_type: ALL_TYPES }),
      'invalid_request',
      [900144],
      { description: /continuation_token/ },
    );
    expectError(
      await post(`${SU}/start`, { client_id: SPA, challenge_type: ALL_TYPES }),
      'invalid_request',
      [900144],
      { description: /username/ },
    );

    const needPassword = jsonOf(await suOob(token, code));
    const pwToken = needPassword.continuation_token as string;
    expectError(
      await suContinue(pwToken, { grant_type: 'password' }),
      'invalid_request',
      [900144],
      {
        description: /'password'/,
      },
    );
    const attrToken = tokenOf(await suPassword(pwToken, PASSWORD));
    expectError(
      await suContinue(attrToken, { grant_type: 'attributes' }),
      'invalid_request',
      [900144],
      { description: /'attributes'/ },
    );
    expectError(
      await suContinue(attrToken, { grant_type: 'attributes', attributes: '[]' }),
      'invalid_request',
      [900144],
      { description: /JSON object/ },
    );
  });

  it('reports client and token errors', async () => {
    await startApp();
    const started = tokenOf(await suStart(NEW_EMAIL));

    expectError(
      await post(`${SU}/start`, { username: NEW_EMAIL, challenge_type: ALL_TYPES }),
      'invalid_request',
      [90100],
      { description: /client_id parameter/ },
    );
    // A malformed client_id is invalid; a well-formed unknown one is unauthorized.
    expectError(await suStart(NEW_EMAIL, {}, 'unknown-client'), 'invalid_request', [90100]);
    expectError(await suStart(NEW_EMAIL, {}, UNKNOWN_GUID), 'unauthorized_client', [700016]);
    expectError(await suStart(NEW_EMAIL, {}, DAEMON), 'invalid_client', [700016], {
      suberror: 'nativeauthapi_disabled',
    });
    expectError(await suChallenge('garbage'), 'invalid_grant', [55200]);
    expectError(await suOob('garbage', '1'), 'invalid_request', [55200]);
    // A token is bound to its client.
    expectError(await suChallenge(started, MOBILE), 'invalid_grant', [55200]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expectError(await suChallenge(started), 'expired_token', [552003]);
  });
});

describe('sign-up: code sender and locale', () => {
  it('answers server_error when the code is not delivered', async () => {
    const failing: CodeSender = {
      send: () => Promise.resolve({ delivered: false, reason: 'smtp down' }),
    };
    await startApp({}, { codeSender: failing });
    const started = await suStart(NEW_EMAIL);
    expectError(await suChallenge(tokenOf(started)), 'server_error', [1100001]);
  });

  it('passes signUp, the surface and the Accept-Language primary tag to the sender', async () => {
    const seen: CodeDeliveryRequest[] = [];
    const sender: CodeSender = {
      send: (req) => {
        seen.push(req);
        return Promise.resolve({ delivered: true });
      },
    };
    await startApp({}, { codeSender: sender });
    const started = await suStart(NEW_EMAIL);
    await suChallenge(tokenOf(started), SPA, ALL_TYPES, { 'accept-language': 'fr-FR,fr;q=0.9' });
    await suChallenge(tokenOf(started));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      requestType: 'signUp',
      surface: 'native',
      to: NEW_EMAIL,
      clientId: SPA,
      locale: 'fr-FR',
    });
    expect(seen[1]).not.toHaveProperty('locale');
  });
});

/** Run reset start and challenge; returns the `oob` token and the code sent to `to`. */
async function resetToOob(
  username: string,
  to: string,
  client = SPA,
): Promise<{ token: string; code: string }> {
  const started = await rpStart(username, {}, client);
  expect(started.statusCode).toBe(200);
  const challenged = await rpChallenge(tokenOf(started), client);
  expect(challenged.statusCode).toBe(200);
  return { token: tokenOf(challenged), code: await lastCode(to) };
}

/** Run a reset up to the `verified` token. */
async function resetToVerified(username: string, to: string, client = SPA): Promise<string> {
  const { token, code } = await resetToOob(username, to, client);
  const verified = await rpOob(token, code, client);
  expect(verified.statusCode).toBe(200);
  return tokenOf(verified);
}

/** Whether the native password sign-in of `username` accepts `password`. */
async function canSignInWith(username: string, password: string): Promise<boolean> {
  const init = await initiate(username);
  const chal = await post(CHALLENGE_PATH, {
    client_id: SPA,
    continuation_token: tokenOf(init),
    challenge_type: ALL_TYPES,
  });
  return (await tokenPassword(tokenOf(chal), password)).statusCode === 200;
}

describe('password reset: RP-A happy path (the order a native web client follows)', () => {
  it('start, challenge, code, submit, poll, then signs in with the new password', async () => {
    await startApp();
    expect(await canSignInWith(ADA, PASSWORD)).toBe(true);

    const started = await rpStart(ADA);
    expect(started.statusCode).toBe(200);
    expect(started.headers['cache-control']).toBe('no-store');
    expect(Object.keys(jsonOf(started))).toEqual(['continuation_token']);

    const challenged = await rpChallenge(tokenOf(started));
    expect(challenged.statusCode).toBe(200);
    const oobBody = jsonOf(challenged);
    expect(Object.keys(oobBody).sort()).toEqual([
      'binding_method',
      'challenge_channel',
      'challenge_target_label',
      'challenge_type',
      'code_length',
      'continuation_token',
      'interval',
    ]);
    expect(oobBody).toMatchObject({
      challenge_type: 'oob',
      binding_method: 'prompt',
      challenge_target_label: 'a***a@ex**p**.dev',
      challenge_channel: 'email',
      code_length: 8,
      interval: 300,
    });
    const sent = await outbox(ADA);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      requestType: 'passwordReset',
      surface: 'native',
      clientId: SPA,
      to: ADA,
      channel: 'email',
    });
    expect(sent[0]!.code).toMatch(/^\d{8}$/);

    const verified = await rpOob(oobBody.continuation_token as string, sent[0]!.code);
    expect(verified.statusCode).toBe(200);
    expect(Object.keys(jsonOf(verified)).sort()).toEqual(['continuation_token', 'expires_in']);
    expect(jsonOf(verified).expires_in).toBe(600);

    const submitted = await rpSubmit(tokenOf(verified), NEW_PASSWORD);
    expect(submitted.statusCode).toBe(200);
    expect(Object.keys(jsonOf(submitted)).sort()).toEqual(['continuation_token', 'poll_interval']);
    expect(jsonOf(submitted).poll_interval).toBe(2);

    const polled = await rpPoll(tokenOf(submitted));
    expect(polled.statusCode).toBe(200);
    expect(Object.keys(jsonOf(polled)).sort()).toEqual(['continuation_token', 'status']);
    expect(jsonOf(polled).status).toBe('succeeded');

    // The poll's token signs the user in.
    await expectTokens(await tokenContinuation(tokenOf(polled)), ADA);

    // The old password is gone, the new one works.
    expect(await canSignInWith(ADA, PASSWORD)).toBe(false);
    expect(await canSignInWith(ADA, NEW_PASSWORD)).toBe(true);
    const init = await initiate(ADA);
    const chal = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: tokenOf(init),
      challenge_type: ALL_TYPES,
    });
    expectError(await tokenPassword(tokenOf(chal), PASSWORD), 'invalid_grant', [50126]);
  });

  it('finds the account by a userName identity, by e-mail in any case', async () => {
    await startApp();
    const { code } = await resetToOob(ADA_NAME, ADA);
    expect(code).toMatch(/^\d{8}$/);
    const started = await rpStart('ADA@Example.DEV');
    expect(started.statusCode).toBe(200);
    expect(jsonOf(started)).toHaveProperty('continuation_token');
  });

  it('refuses a password-less account at start (user_has_no_password, 500222)', async () => {
    await startApp();
    const email = 'nopw@example.dev';
    const user = ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: email,
      mail: email,
      displayName: 'No Password',
    });
    expect(user.hasPassword).toBe(false);
    expectError(await rpStart(email), 'invalid_request', [500222], {
      description: /does not have a password/,
    });
    expect(await outbox(email)).toEqual([]);
  });

  it('gives the code-verified token a 600 s lifetime; a started token keeps 15 minutes', async () => {
    await startApp();
    const startedToken = tokenOf(await rpStart(ADA));
    const { token, code } = await resetToOob(ADA, ADA);
    const verified = tokenOf(await rpOob(token, code));

    vi.useFakeTimers({ toFake: ['Date'] });
    const issued = Date.now();
    vi.setSystemTime(issued + 590_000);
    expect((await rpSubmit(verified, SEED.userPassword)).statusCode).toBe(200);
    vi.setSystemTime(issued + 601_000);
    expectError(await rpSubmit(verified, SEED.userPassword), 'expired_token', [552003]);
    expect((await rpChallenge(startedToken)).statusCode).toBe(200);
  });
});

describe('password reset: resend and retries', () => {
  it('RP-B: a resend sends a new code, and only the newest token and code work together', async () => {
    await startApp();
    const started = await rpStart(ADA);
    const first = await rpChallenge(tokenOf(started));
    const firstCode = await lastCode(ADA);
    const second = await rpChallenge(tokenOf(first));
    const secondCode = await lastCode(ADA);
    expect((await outbox(ADA)).length).toBe(2);
    expect(secondCode).not.toBe(firstCode);

    expectError(await rpOob(tokenOf(second), firstCode), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    // The first token with the first code is refused too: the resend invalidated that code.
    expectError(await rpOob(tokenOf(first), firstCode), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    // A wrong code does not spend the token.
    expectError(await rpOob(tokenOf(second), '00000000'), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
    expect((await rpOob(tokenOf(second), secondCode)).statusCode).toBe(200);
  });

  it('retries the same verified token after a short new password', async () => {
    await startApp();
    const verified = await resetToVerified(ADA, ADA);
    expectError(await rpSubmit(verified, 'short'), 'invalid_grant', [399246], {
      suberror: 'password_too_short',
    });
    expect(await canSignInWith(ADA, PASSWORD)).toBe(true);
    expect((await rpSubmit(verified, NEW_PASSWORD)).statusCode).toBe(200);
    expect(await canSignInWith(ADA, NEW_PASSWORD)).toBe(true);
  });

  it('reports a too-long and a too-weak new password; the same token then works', async () => {
    await startApp();
    const verified = await resetToVerified(ADA, ADA);
    expectError(await rpSubmit(verified, LONG_PASSWORD), 'invalid_grant', [399246], {
      suberror: 'password_too_long',
    });
    expectError(await rpSubmit(verified, WEAK_PASSWORD), 'invalid_grant', [399246], {
      suberror: 'password_too_weak',
    });
    expect((await rpSubmit(verified, PASSWORD)).statusCode).toBe(200);
  });

  it('applies a replayed submit again, and keeps poll and the grant reusable', async () => {
    await startApp();
    const verified = await resetToVerified(ADA, ADA);
    const first = await rpSubmit(verified, NEW_PASSWORD);
    const secondPassword = `${NEW_PASSWORD}2`;
    const second = await rpSubmit(verified, secondPassword);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(await canSignInWith(ADA, NEW_PASSWORD)).toBe(false);
    expect(await canSignInWith(ADA, secondPassword)).toBe(true);

    const polled = tokenOf(second);
    expect(jsonOf(await rpPoll(polled)).status).toBe('succeeded');
    const completed = tokenOf(await rpPoll(polled));
    await expectTokens(await tokenContinuation(completed), ADA);
    await expectTokens(await tokenContinuation(completed), ADA);

    // The code step does not replay: the code is spent once it was accepted.
    const { token, code } = await resetToOob(ADA, ADA);
    expect((await rpOob(token, code)).statusCode).toBe(200);
    expectError(await rpOob(token, code), 'invalid_grant', [50181], {
      suberror: 'invalid_oob_value',
    });
  });
});

describe('password reset: start, gating and errors', () => {
  it('answers 50034 for an unknown or a disabled account, and a missing username with 900144', async () => {
    await startApp();
    expectError(await rpStart('nobody@example.dev'), 'user_not_found', [50034]);
    const grace = ctx.app.store.users.getByUpn('grace@example.dev')!;
    ctx.app.store.users.update(grace.id, { accountEnabled: false });
    expectError(await rpStart('grace@example.dev'), 'user_not_found', [50034]);
    expectError(await rpStart(''), 'invalid_request', [900144], { description: /username/ });
    expectError(
      await post(`${RP}/start`, { client_id: SPA, challenge_type: ALL_TYPES }),
      'invalid_request',
      [900144],
      { description: /username/ },
    );
  });

  it('refuses reset when it is off or password mode is off, and redirects when oob is not offered', async () => {
    await startApp({ passwordReset: false });
    expectError(await rpStart(ADA), 'invalid_request', [90100], { description: /not enabled/ });
    await ctx.close();

    await startApp({ requirePassword: false });
    expectError(await rpStart(ADA), 'invalid_request', [90100], { description: /not enabled/ });
    await ctx.close();

    await startApp();
    expect(jsonOf(await rpStart(ADA, {}, SPA, 'password redirect'))).toEqual({
      challenge_type: 'redirect',
    });
    const started = await rpStart(ADA);
    expect(jsonOf(await rpChallenge(tokenOf(started), SPA, 'password redirect'))).toEqual({
      challenge_type: 'redirect',
    });
    expect(await outbox(ADA)).toEqual([]);
  });

  it('answers redirect for an account with nowhere to send a code', async () => {
    await startApp();
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'noaddress',
      displayName: 'N',
      password: SEED.userPassword,
    });
    expect(jsonOf(await rpStart('noaddress'))).toEqual({ challenge_type: 'redirect' });
  });

  it('requires challenge_type with redirect', async () => {
    await startApp();
    expectError(
      await post(`${RP}/start`, { client_id: SPA, username: ADA }),
      'invalid_request',
      [900144],
      { description: /challenge_type/ },
    );
    expectError(await rpStart(ADA, {}, SPA, 'oob'), 'invalid_request', [901007], {
      description: /redirect/,
    });
    const started = await rpStart(ADA);
    expectError(
      await rpChallenge(tokenOf(started), SPA, 'password oob'),
      'invalid_request',
      [901007],
      {
        description: /redirect/,
      },
    );
  });

  it('reports client and token errors', async () => {
    await startApp();
    const started = tokenOf(await rpStart(ADA));
    expectError(
      await post(`${RP}/start`, { username: ADA, challenge_type: ALL_TYPES }),
      'invalid_request',
      [90100],
      { description: /client_id parameter/ },
    );
    expectError(await rpStart(ADA, {}, 'unknown-client'), 'invalid_request', [90100]);
    expectError(await rpStart(ADA, {}, UNKNOWN_GUID), 'unauthorized_client', [700016]);
    expectError(await rpStart(ADA, {}, DAEMON), 'invalid_client', [700016], {
      suberror: 'nativeauthapi_disabled',
    });
    expectError(await rpChallenge('garbage'), 'invalid_request', [55200]);
    expectError(await rpOob('garbage', '1'), 'invalid_request', [55200]);
    expectError(await rpSubmit('garbage', NEW_PASSWORD), 'invalid_request', [55200]);
    expectError(await rpPoll('garbage'), 'invalid_request', [55200]);
    expectError(await rpChallenge(started, MOBILE), 'invalid_request', [55200]);
    for (const path of ['challenge', 'continue', 'submit', 'poll_completion']) {
      expectError(
        await post(`${RP}/${path}`, { client_id: SPA, challenge_type: ALL_TYPES }),
        'invalid_request',
        [900144],
        { description: /continuation_token/ },
      );
    }

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expectError(await rpChallenge(started), 'expired_token', [552003]);
  });

  it('answers server_error when the code is not delivered', async () => {
    const failing: CodeSender = {
      send: () => Promise.resolve({ delivered: false, reason: 'smtp down' }),
    };
    await startApp({}, { codeSender: failing });
    const started = await rpStart(ADA);
    expectError(await rpChallenge(tokenOf(started)), 'server_error', [1100001]);
  });

  it('passes passwordReset, the surface and the Accept-Language primary tag to the sender', async () => {
    const seen: CodeDeliveryRequest[] = [];
    const sender: CodeSender = {
      send: (req) => {
        seen.push(req);
        return Promise.resolve({ delivered: true });
      },
    };
    await startApp({}, { codeSender: sender });
    const started = await rpStart(ADA);
    await rpChallenge(tokenOf(started), SPA, ALL_TYPES, { 'accept-language': 'de-DE,de;q=0.8' });
    await rpChallenge(tokenOf(started));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      requestType: 'passwordReset',
      surface: 'native',
      to: ADA,
      clientId: SPA,
      locale: 'de-DE',
    });
    expect(seen[1]).not.toHaveProperty('locale');
  });
});

describe('password reset: wrong steps, flows and parameters', () => {
  it('refuses a step the token is not at (90100)', async () => {
    await startApp();
    const startedToken = tokenOf(await rpStart(ADA));
    expectError(await rpOob(startedToken, '12345678'), 'invalid_request', [90100]);
    expectError(await rpSubmit(startedToken, NEW_PASSWORD), 'invalid_request', [90100]);
    expectError(await rpPoll(startedToken), 'invalid_request', [90100]);
    expectError(await tokenContinuation(startedToken), 'invalid_request', [90100]);

    const { token, code } = await resetToOob(ADA, ADA);
    expectError(await rpSubmit(token, NEW_PASSWORD), 'invalid_request', [90100]);
    expectError(await rpPoll(token), 'invalid_request', [90100]);
    const verified = tokenOf(await rpOob(token, code));
    expectError(await rpOob(verified, code), 'invalid_request', [90100]);
    expectError(await rpChallenge(verified), 'invalid_request', [90100]);
    expectError(await rpPoll(verified), 'invalid_request', [90100]);
    expectError(await tokenContinuation(verified), 'invalid_request', [90100]);

    const submitted = tokenOf(await rpSubmit(verified, NEW_PASSWORD));
    expectError(await rpSubmit(submitted, NEW_PASSWORD), 'invalid_request', [90100]);
    expectError(await rpOob(submitted, code), 'invalid_request', [90100]);
    expectError(await tokenContinuation(submitted), 'invalid_request', [90100]);

    const completed = tokenOf(await rpPoll(submitted));
    expectError(await rpPoll(completed), 'invalid_request', [90100]);
    expectError(await rpChallenge(completed), 'invalid_request', [90100]);
  });

  it('keeps the flows apart (90100)', async () => {
    await startApp();
    const reset = tokenOf(await rpStart(ADA));
    expectError(await suChallenge(reset), 'invalid_request', [90100]);
    expectError(await suOob(reset, '12345678'), 'invalid_request', [90100]);
    expectError(
      await post(CHALLENGE_PATH, {
        client_id: SPA,
        continuation_token: reset,
        challenge_type: ALL_TYPES,
      }),
      'invalid_request',
      [90100],
    );
    expectError(await tokenPassword(reset, PASSWORD), 'invalid_request', [90100]);

    const signIn = tokenOf(await initiate(ADA));
    expectError(await rpChallenge(signIn), 'invalid_request', [90100]);
    expectError(await rpOob(signIn, '12345678'), 'invalid_request', [90100]);
    expectError(await rpSubmit(signIn, NEW_PASSWORD), 'invalid_request', [90100]);

    const signUpStarted = tokenOf(await suStart(NEW_EMAIL));
    expectError(await rpChallenge(signUpStarted), 'invalid_request', [90100]);
    const signUpCompleted = await signUp(NEW_EMAIL);
    expectError(await rpPoll(signUpCompleted), 'invalid_request', [90100]);
    expectError(await rpSubmit(signUpCompleted, NEW_PASSWORD), 'invalid_request', [90100]);
  });

  it('answers invalid_grant for an unsupported grant, and missing parameters with 900144', async () => {
    await startApp();
    const { token, code } = await resetToOob(ADA, ADA);
    expectError(await rpContinue(token, {}), 'invalid_request', [900144], {
      description: /grant_type/,
    });
    expectError(await rpContinue(token, { grant_type: 'password' }), 'invalid_grant', [70003]);
    expectError(await rpContinue(token, { grant_type: 'oob' }), 'invalid_request', [900144], {
      description: /'oob'/,
    });
    const verified = tokenOf(await rpOob(token, code));
    expectError(
      await post(`${RP}/submit`, { client_id: SPA, continuation_token: verified }),
      'invalid_request',
      [900144],
      { description: /new_password/ },
    );
  });

  it('answers 50057 for an account disabled before submit and 50034 for one deleted', async () => {
    await startApp();
    const verified = await resetToVerified(ADA, ADA);
    const ada = ctx.app.store.users.getByUpn(ADA)!;
    ctx.app.store.users.update(ada.id, { accountEnabled: false });
    expectError(await rpSubmit(verified, NEW_PASSWORD), 'invalid_grant', [50057]);
    ctx.app.store.users.update(ada.id, { accountEnabled: true });
    const submitted = tokenOf(await rpSubmit(verified, NEW_PASSWORD));

    ctx.app.store.users.delete(ada.id);
    expectError(await rpSubmit(verified, NEW_PASSWORD), 'invalid_grant', [50034]);
    expectError(await rpPoll(submitted), 'invalid_grant', [50034]);
    expectError(await rpChallenge(verified), 'invalid_request', [90100]);
  });

  it('answers 50057 at the grant for an account disabled after the reset, and 50034 for a deleted one', async () => {
    await startApp();
    const verified = await resetToVerified(ADA, ADA);
    const completed = tokenOf(await rpPoll(tokenOf(await rpSubmit(verified, NEW_PASSWORD))));
    const ada = ctx.app.store.users.getByUpn(ADA)!;
    ctx.app.store.users.update(ada.id, { accountEnabled: false });
    expectError(await tokenContinuation(completed), 'invalid_grant', [50057]);
    ctx.app.store.users.delete(ada.id);
    expectError(await tokenContinuation(completed), 'invalid_grant', [50034]);
  });

  it('answers 50034 at challenge, and sends no code, when the user was disabled after start', async () => {
    await startApp();
    const started = tokenOf(await rpStart(ADA));
    const ada = ctx.app.store.users.getByUpn(ADA)!;
    ctx.app.store.users.update(ada.id, { accountEnabled: false });
    expectError(await rpChallenge(started), 'user_not_found', [50034]);
    expect(await outbox(ADA)).toEqual([]);
  });

  it('answers 50034 at challenge when the user was deleted after start', async () => {
    await startApp();
    const started = tokenOf(await rpStart(ADA));
    ctx.app.store.users.delete(ctx.app.store.users.getByUpn(ADA)!.id);
    expectError(await rpChallenge(started), 'invalid_grant', [50034]);
  });
});

describe('continuation_token grant', () => {
  it('signs in a completed sign-up repeatedly, ignoring username, with refresh only for offline_access', async () => {
    await startApp();
    const completed = await signUp(NEW_EMAIL);
    await expectTokens(
      await tokenContinuation(completed, { username: 'someone.else@example.dev' }),
      NEW_EMAIL,
    );
    await expectTokens(await tokenContinuation(completed), NEW_EMAIL);
    await expectTokens(await tokenContinuation(completed, {}, SPA, 'openid profile'), NEW_EMAIL, {
      refresh: false,
      scope: 'openid profile',
    });
  });

  it('refuses a token that is not completed, another client, and a bad scope', async () => {
    await startApp();
    const started = tokenOf(await suStart(NEW_EMAIL));
    expectError(await tokenContinuation(started), 'invalid_request', [90100]);
    const { token } = await startToOob('c@example.dev');
    expectError(await tokenContinuation(token), 'invalid_request', [90100]);

    const completed = await signUp(NEW_EMAIL);
    expectError(await tokenContinuation(completed, {}, MOBILE), 'invalid_grant', [55200]);
    expectError(await tokenContinuation(completed, {}, SPA, ''), 'invalid_scope', [70011]);
    expectError(
      await tokenContinuation(completed, {}, SPA, 'api://nope/x'),
      'invalid_scope',
      [70011],
    );
    expectError(await tokenContinuation('garbage'), 'invalid_grant', [55200]);
    expectError(
      await post(TOKEN_PATH, { client_id: SPA, grant_type: 'continuation_token', scope: SCOPE }),
      'invalid_request',
      [900144],
      { description: /continuation_token/ },
    );
    expectError(
      await post(TOKEN_PATH, {
        client_id: DAEMON,
        continuation_token: completed,
        grant_type: 'continuation_token',
        scope: SCOPE,
      }),
      'invalid_client',
      [700016],
      { suberror: 'nativeauthapi_disabled' },
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expectError(await tokenContinuation(completed), 'expired_token', [552003]);
  });

  it('answers 50057 for a disabled account and 50034 for a deleted one', async () => {
    await startApp();
    const completed = await signUp(NEW_EMAIL);
    const user = ctx.app.store.users.findByEmail(NEW_EMAIL)!;
    ctx.app.store.users.update(user.id, { accountEnabled: false });
    expectError(await tokenContinuation(completed), 'invalid_grant', [50057]);
    ctx.app.store.users.delete(user.id);
    expectError(await tokenContinuation(completed), 'invalid_grant', [50034]);
  });
});

describe('error bodies on the native paths', () => {
  it('answers an OAuth-shaped error for a wrong content type under signup and resetpassword', async () => {
    await startApp();
    for (const path of [`${SU}/start`, `${RP}/start`]) {
      const res = await ctx.inject({
        method: 'POST',
        url: path,
        headers: { 'content-type': 'text/plain' },
        payload: 'client_id=x',
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(typeof jsonOf(res).error).toBe('string');
    }
  });
});

describe('admin API', () => {
  it('does not accept a passwordHash on user creation', async () => {
    await startApp();
    const injected = `${PASSWORD}-injected`;
    const res = await ctx.inject({
      method: 'POST',
      url: '/admin/api/users',
      payload: {
        userPrincipalName: 'hash.injection@example.dev',
        displayName: 'Hash Injection',
        passwordHash: hashPassword(injected),
      },
    });
    expect(res.statusCode).toBe(201);
    const user = ctx.app.store.users.getByUpn('hash.injection@example.dev')!;
    expect(user.hasPassword).toBe(false);
    expect(ctx.app.store.users.verifyPassword(user.id, injected)).toBe(false);
  });
});
