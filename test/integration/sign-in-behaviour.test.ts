import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for hosted sign-in behaviour: SSO session reuse, `prompt` (`none`, `login`),
 * `max_age` + `auth_time`, `login_hint` against the session, `response_mode=form_post` and logout.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = SEED.appSpaId;
const REDIRECT = SEED.spaRedirectUri;
const SCOPE = `openid profile api://${SPA}/${SEED.spaScopeValue}`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

let ctx: TestApp;
afterEach(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

interface Pkce {
  verifier: string;
  challenge: string;
}
function pkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
  };
}

function authorizeUrl(extra: Record<string, string> = {}, p: Pkce = pkce()): string {
  return `${AUTHORIZE_PATH}?${new URLSearchParams({
    client_id: SPA,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
    state: 'st1',
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    ...extra,
  }).toString()}`;
}

function hidden(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  const c = list.find((x) => x.startsWith('el_session='));
  if (!c) throw new Error('no session cookie');
  return c.split(';')[0]!;
}

function locationOf(res: { headers: Record<string, unknown> }): URL {
  return new URL(String(res.headers.location));
}

/** Interactive sign-in as `userId`; returns the session cookie and the issued redirect. */
async function signIn(userId: string, extra: Record<string, string> = {}, p: Pkce = pkce()) {
  const page = await ctx.inject({ method: 'GET', url: authorizeUrl(extra, p) });
  expect(page.statusCode).toBe(200);
  const res = await ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: new URLSearchParams({
      __el_state: hidden(page.body, '__el_state'),
      __el_user: userId,
    }).toString(),
  });
  expect(res.statusCode).toBe(302);
  return { cookie: cookieOf(res), res, pkce: p };
}

async function redeem(code: string, verifier: string) {
  const res = await ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: SPA,
      code_verifier: verifier,
    }).toString(),
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { id_token: string };
  return JSON.parse(Buffer.from(body.id_token.split('.')[1]!, 'base64url').toString()) as Record<
    string,
    unknown
  >;
}

describe('SSO session', () => {
  it('a second authorize with the cookie signs in silently', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const res = await ctx.inject({ method: 'GET', url: authorizeUrl(), headers: { cookie } });
    expect(res.statusCode).toBe(302);
    expect(locationOf(res).searchParams.get('code')).toBeTruthy();
    expect(locationOf(res).searchParams.get('state')).toBe('st1');
  });

  it('prompt=none without a session returns login_required (AADSTS50058) in the response mode', async () => {
    ctx = await buildTestApp();
    const q = await ctx.inject({ method: 'GET', url: authorizeUrl({ prompt: 'none' }) });
    expect(q.statusCode).toBe(302);
    expect(locationOf(q).searchParams.get('error')).toBe('login_required');
    expect(locationOf(q).searchParams.get('error_description')).toContain('AADSTS50058');
    expect(locationOf(q).searchParams.get('state')).toBe('st1');
    const f = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'none', response_mode: 'fragment' }),
    });
    expect(new URLSearchParams(locationOf(f).hash.slice(1)).get('error')).toBe('login_required');
  });

  it('prompt=none with a session issues a code', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'none' }),
      headers: { cookie },
    });
    expect(locationOf(res).searchParams.get('code')).toBeTruthy();
  });

  it('prompt=login forces the sign-in page even with a session', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'login' }),
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('__el_state');
  });

  it('form_post silent sign-in answers with an auto-submitting form', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ response_mode: 'form_post' }),
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('name="code"');
    expect(res.body).toContain('name="state"');
  });

  it('logout clears the session, so the next prompt=none is login_required', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const out = await ctx.inject({
      method: 'GET',
      url: `/${T}/oauth2/v2.0/logout`,
      headers: { cookie },
    });
    expect(String(out.headers['set-cookie'])).toContain('el_session=;');
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'none' }),
      headers: { cookie },
    });
    expect(locationOf(res).searchParams.get('error')).toBe('login_required');
  });
});

describe('max_age and auth_time', () => {
  it('rejects a malformed max_age with invalid_request', async () => {
    ctx = await buildTestApp();
    const res = await ctx.inject({ method: 'GET', url: authorizeUrl({ max_age: 'soon' }) });
    expect(res.statusCode).toBe(302);
    expect(locationOf(res).searchParams.get('error')).toBe('invalid_request');
  });

  it('an older session forces re-authentication (prompt=none: login_required)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    vi.setSystemTime(new Date('2026-12-08T10:00:30Z'));

    const fresh = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ max_age: '3600' }),
      headers: { cookie },
    });
    expect(locationOf(fresh).searchParams.get('code')).toBeTruthy();

    const stale = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ max_age: '10' }),
      headers: { cookie },
    });
    expect(stale.statusCode).toBe(200);

    const silent = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ max_age: '10', prompt: 'none' }),
      headers: { cookie },
    });
    expect(locationOf(silent).searchParams.get('error')).toBe('login_required');
  });

  it('the ID token carries auth_time = the sign-in time when max_age is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    ctx = await buildTestApp();
    const first = await signIn(SEED.userAliceId, { max_age: '3600' });
    const t0 = Math.floor(Date.parse('2026-12-08T10:00:00Z') / 1000);
    const claims = await redeem(
      locationOf(first.res).searchParams.get('code')!,
      first.pkce.verifier,
    );
    expect(claims.auth_time).toBe(t0);

    // Silent reuse 30 s later keeps the original sign-in time.
    vi.setSystemTime(new Date('2026-12-08T10:00:30Z'));
    const p = pkce();
    const silent = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ max_age: '3600' }, p),
      headers: { cookie: first.cookie },
    });
    const again = await redeem(locationOf(silent).searchParams.get('code')!, p.verifier);
    expect(again.auth_time).toBe(t0);
  });

  it('without max_age the ID token has no auth_time (default behaviour)', async () => {
    ctx = await buildTestApp();
    const s = await signIn(SEED.userAliceId);
    const claims = await redeem(locationOf(s.res).searchParams.get('code')!, s.pkce.verifier);
    expect(claims).not.toHaveProperty('auth_time');
  });
});

describe('login_hint against the session', () => {
  it('a hint for another account does not reuse the session', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const silent = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ login_hint: 'bob@entralocal.dev', prompt: 'none' }),
      headers: { cookie },
    });
    expect(locationOf(silent).searchParams.get('error')).toBe('login_required');
    const page = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ login_hint: 'bob@entralocal.dev' }),
      headers: { cookie },
    });
    expect(page.statusCode).toBe(200);
  });

  it('a hint for the signed-in account (any case) keeps the silent sign-in', async () => {
    ctx = await buildTestApp();
    const { cookie } = await signIn(SEED.userAliceId);
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ login_hint: 'Alice@EntraLocal.dev', prompt: 'none' }),
      headers: { cookie },
    });
    expect(locationOf(res).searchParams.get('code')).toBeTruthy();
  });
});
