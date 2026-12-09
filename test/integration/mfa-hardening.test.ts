import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';
import {
  MFA_APP,
  MFA_PASSWORD,
  MFA_REDIRECT,
  MFA_USER,
  PLAIN_APP,
  mfaDirectory,
} from '../helpers/mfaDirectory.js';

/**
 * Hosted MFA hardening: SSO sessions and Conditional-Access-style step-up, the lifetime and
 * one-time use of the `__el_mfa` state, device-code approval, the account picker and the e-mail
 * OTP sign-in method.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const DEVICECODE_PATH = `/${T}/oauth2/v2.0/devicecode`;
const VERIFY_PATH = `/${T}/oauth2/v2.0/devicecode/verify`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

let ctx: TestApp;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.close();
});

async function start(
  overrides: Parameters<typeof buildTestApp>[0] = {},
  directory = mfaDirectory(),
): Promise<void> {
  ctx = await buildTestApp({
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory,
    ...overrides,
  });
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const post = (fields: Record<string, string>, cookie?: string) =>
  ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: { ...FORM_HEADERS, ...(cookie ? { cookie } : {}) },
    payload: form(fields),
  });

const unescapeHtml = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescapeHtml(m[1]!);
}
const simulatedCode = (html: string): string => /el-simulated-code">(\d{6})</.exec(html)![1]!;
const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const sc = res.headers['set-cookie'];
  return (Array.isArray(sc) ? String(sc[0]) : String(sc)).split(';')[0]!;
};

const redirectFor = (clientId: string): string =>
  clientId === PLAIN_APP ? 'myapp://auth' : MFA_REDIRECT;

interface Attempt {
  state: string;
  verifier: string;
}
async function authorize(
  clientId: string,
  extra: Record<string, string> = {},
  cookie?: string,
): Promise<{ res: Awaited<ReturnType<TestApp['inject']>>; verifier: string }> {
  const verifier = randomBytes(32).toString('base64url');
  const res = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectFor(clientId),
      scope: 'openid profile',
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256',
      ...extra,
    }).toString()}`,
    headers: cookie ? { cookie } : {},
  });
  return { res, verifier };
}
async function attempt(clientId: string): Promise<Attempt> {
  const { res, verifier } = await authorize(clientId);
  expect(res.statusCode, res.body).toBe(200);
  return { state: inputValue(res.body, '__el_state'), verifier };
}
const passwordSignIn = (a: Attempt) =>
  post({ __el_state: a.state, __el_username: MFA_USER, __el_password: MFA_PASSWORD });
const verify = (a: Attempt, mfa: string, code: string) =>
  post({ __el_state: a.state, __el_mfa: mfa, __el_mfa_step: 'verify', __el_mfa_code: code });
const resend = (a: Attempt, mfa: string) =>
  post({ __el_state: a.state, __el_mfa: mfa, __el_mfa_step: 'resend' });

async function redeem(location: string, verifier: string, clientId: string) {
  const res = await ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: new URL(location).searchParams.get('code')!,
      redirect_uri: redirectFor(clientId),
      code_verifier: verifier,
    }),
  });
  expect(res.statusCode, res.body).toBe(200);
  return decodeJwt((res.json() as { id_token: string }).id_token);
}

/** Full password + MFA sign-in on `clientId`; returns the session cookie. */
async function mfaSignIn(clientId: string): Promise<string> {
  const a = await attempt(clientId);
  const challenge = await passwordSignIn(a);
  const done = await verify(
    a,
    inputValue(challenge.body, '__el_mfa'),
    simulatedCode(challenge.body),
  );
  expect(done.statusCode).toBe(302);
  return cookieOf(done);
}

describe('SSO session and MFA', () => {
  it('a session from an app without MFA does not satisfy an MFA app', async () => {
    await start();
    const a = await attempt(PLAIN_APP);
    const signedIn = await passwordSignIn(a);
    expect(signedIn.statusCode).toBe(302);
    const cookie = cookieOf(signedIn);

    const silent = await authorize(MFA_APP, { prompt: 'none', state: 's' }, cookie);
    expect(silent.res.statusCode).toBe(302);
    const loc = new URL(String(silent.res.headers.location));
    expect(loc.searchParams.get('error')).toBe('interaction_required');
    expect(loc.searchParams.get('error_description')).toContain('AADSTS50076');
    expect(loc.searchParams.get('code')).toBeNull();

    const interactive = await authorize(MFA_APP, {}, cookie);
    expect(interactive.res.statusCode).toBe(200);
    expect(interactive.res.body).toContain('name="__el_mfa_code"');
  });

  it('a session that completed MFA carries amr on later SSO codes, and is reused silently', async () => {
    await start();
    const cookie = await mfaSignIn(MFA_APP);
    const silent = await authorize(MFA_APP, { prompt: 'none' }, cookie);
    expect(silent.res.statusCode).toBe(302);
    const claims = await redeem(String(silent.res.headers.location), silent.verifier, MFA_APP);
    expect(claims.amr).toEqual(['pwd', 'mfa']);

    const plain = await authorize(PLAIN_APP, { prompt: 'none' }, cookie);
    expect(plain.res.statusCode).toBe(302);
    expect(new URL(String(plain.res.headers.location)).searchParams.get('code')).toBeTruthy();
  });

  it('completing the challenge from a pwd session upgrades the session', async () => {
    await start();
    const plainCookie = cookieOf(await passwordSignIn(await attempt(PLAIN_APP)));
    const interactive = await authorize(MFA_APP, {}, plainCookie);
    const state = inputValue(interactive.res.body, '__el_state');
    const done = await verify(
      { state, verifier: interactive.verifier },
      inputValue(interactive.res.body, '__el_mfa'),
      simulatedCode(interactive.res.body),
    );
    expect(done.statusCode).toBe(302);
    const claims = await redeem(String(done.headers.location), interactive.verifier, MFA_APP);
    expect(claims.amr).toEqual(['pwd', 'mfa']);
    const silent = await authorize(MFA_APP, { prompt: 'none' }, cookieOf(done));
    expect(new URL(String(silent.res.headers.location)).searchParams.get('code')).toBeTruthy();
  });
});

describe('__el_mfa state lifetime and one-time use', () => {
  it('rejects an expired state for verify and resend, and does not send a new code', async () => {
    await start();
    const a = await attempt(MFA_APP);
    const challenge = await passwordSignIn(a);
    const mfa = inputValue(challenge.body, '__el_mfa');
    const code = simulatedCode(challenge.body);
    const sentBefore = ctx.app.codeDelivery.outbox({ to: MFA_USER }).length;

    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 16 * 60 * 1000);
    for (const res of [await verify(a, mfa, code), await resend(a, mfa)]) {
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(res.body).toContain('expired');
    }
    expect(ctx.app.codeDelivery.outbox({ to: MFA_USER })).toHaveLength(sentBefore);
  });

  it('keeps the flow lifetime across a resend', async () => {
    await start();
    const a = await attempt(MFA_APP);
    const challenge = await passwordSignIn(a);
    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 14 * 60 * 1000);
    const again = await resend(a, inputValue(challenge.body, '__el_mfa'));
    expect(again.statusCode).toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(real + 16 * 60 * 1000);
    const late = await resend(a, inputValue(again.body, '__el_mfa'));
    expect(late.statusCode).toBe(400);
  });

  it('accepts a verified state and code only once', async () => {
    await start();
    const a = await attempt(MFA_APP);
    const challenge = await passwordSignIn(a);
    const mfa = inputValue(challenge.body, '__el_mfa');
    const code = simulatedCode(challenge.body);
    expect((await verify(a, mfa, code)).statusCode).toBe(302);
    const replay = await verify(a, mfa, code);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers.location).toBeUndefined();
    expect(replay.headers['set-cookie']).toBeUndefined();
  });

  it('a resend invalidates the previous code', async () => {
    await start();
    const a = await attempt(MFA_APP);
    const first = await passwordSignIn(a);
    const firstMfa = inputValue(first.body, '__el_mfa');
    const firstCode = simulatedCode(first.body);
    const second = await resend(a, firstMfa);
    const secondMfa = inputValue(second.body, '__el_mfa');
    const secondCode = simulatedCode(second.body);

    const old = await verify(a, firstMfa, firstCode);
    expect(old.statusCode).toBe(200);
    expect(old.headers.location).toBeUndefined();
    expect((await verify(a, secondMfa, secondCode)).statusCode).toBe(302);
  });
});

describe('other hosted surfaces', () => {
  it('shows an error page when the user has no address to send the code to', async () => {
    await start();
    ctx.app.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'nomail',
      displayName: 'No Mail',
      password: MFA_PASSWORD,
    });
    const a = await attempt(MFA_APP);
    const res = await post({
      __el_state: a.state,
      __el_username: 'nomail',
      __el_password: MFA_PASSWORD,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('no e-mail address');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('the account picker (REQUIRE_PASSWORD off) produces amr ["mfa"]', async () => {
    await start({ requirePassword: false });
    const a = await attempt(MFA_APP);
    const user = ctx.app.store.users.getByUpn(MFA_USER)!;
    const challenge = await post({ __el_state: a.state, __el_user: user.id });
    expect(challenge.statusCode).toBe(200);
    const done = await verify(a, inputValue(challenge.body, '__el_mfa'), '');
    expect(done.statusCode).toBe(200);
    const ok = await verify(
      a,
      inputValue(challenge.body, '__el_mfa'),
      simulatedCode(challenge.body),
    );
    expect(ok.statusCode).toBe(302);
    const claims = await redeem(String(ok.headers.location), a.verifier, MFA_APP);
    expect(claims.amr).toEqual(['mfa']);
  });

  it('an emailOtp flow with MFA gets no challenge (MFA does not apply to e-mail OTP)', async () => {
    const path = fileURLToPath(
      new URL('../../entra-local.directory.example.json', import.meta.url),
    );
    const doc = JSON.parse(readFileSync(path, 'utf8')) as {
      userFlows: Record<string, unknown>[];
    };
    doc.userFlows[0]!.mfa = { required: true };
    doc.userFlows[0]!.signInMethod = 'emailOtp';
    await start({}, parseDirectory(doc, 'test-directory.json'));
    const { res } = await authorize(MFA_APP);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('__el_ss_step');
    expect(res.body).not.toContain('__el_mfa');
    // A password-only session from another app is reusable here: no step-up.
    const plain = cookieOf(await passwordSignIn(await attempt(PLAIN_APP)));
    const silent = await authorize(MFA_APP, { prompt: 'none' }, plain);
    expect(new URL(String(silent.res.headers.location)).searchParams.get('code')).toBeTruthy();
  });
});

describe('device-code approval and MFA', () => {
  async function deviceUserCode(): Promise<{ userCode: string; deviceCode: string }> {
    const res = await ctx.inject({
      method: 'POST',
      url: DEVICECODE_PATH,
      headers: FORM_HEADERS,
      payload: form({ client_id: MFA_APP, scope: 'openid profile' }),
    });
    const json = res.json() as { user_code: string; device_code: string };
    return { userCode: json.user_code, deviceCode: json.device_code };
  }
  const deviceState = (html: string): string => inputValue(html, '__el_state');
  const verifyPost = (fields: Record<string, string>, cookie?: string) =>
    ctx.inject({
      method: 'POST',
      url: VERIFY_PATH,
      headers: { ...FORM_HEADERS, ...(cookie ? { cookie } : {}) },
      payload: form(fields),
    });

  it('requires the e-mail code before approving an app that requires MFA', async () => {
    await start();
    const { userCode, deviceCode } = await deviceUserCode();
    const lookup = await verifyPost({ __el_step: 'lookup', user_code: userCode });
    const signedIn = await verifyPost({
      __el_step: 'signin',
      __el_state: deviceState(lookup.body),
      user_code: userCode,
      __el_username: MFA_USER,
      __el_password: MFA_PASSWORD,
    });
    const cookie = cookieOf(signedIn);
    const consentState = deviceState(signedIn.body);

    const approve = await verifyPost(
      { __el_step: 'decide', __el_state: consentState, __el_decision: 'approve' },
      cookie,
    );
    expect(approve.body).toContain('name="__el_mfa_code"');
    expect(ctx.app.store.deviceCodes.getByUserCode(userCode)!.status).toBe('pending');

    const mfa = inputValue(approve.body, '__el_mfa');
    const wrong = await verifyPost(
      { __el_state: consentState, __el_mfa: mfa, __el_mfa_step: 'verify', __el_mfa_code: '000000' },
      cookie,
    );
    expect(wrong.body).toContain('incorrect');

    const ok = await verifyPost(
      {
        __el_state: consentState,
        __el_mfa: mfa,
        __el_mfa_step: 'verify',
        __el_mfa_code: simulatedCode(approve.body),
      },
      cookie,
    );
    expect(ok.body).toContain('name="__el_decision"');
    const approved = await verifyPost(
      { __el_step: 'decide', __el_state: deviceState(ok.body), __el_decision: 'approve' },
      cookie,
    );
    expect(approved.body).toContain('all set');
    const polled = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: form({ grant_type: DEVICE_GRANT, client_id: MFA_APP, device_code: deviceCode }),
    });
    expect(polled.statusCode).toBe(200);
  });

  it('does not ask again from a session that already completed MFA', async () => {
    await start();
    const cookie = await mfaSignIn(MFA_APP);
    const { userCode } = await deviceUserCode();
    const lookup = await verifyPost({ __el_step: 'lookup', user_code: userCode }, cookie);
    const approved = await verifyPost(
      { __el_step: 'decide', __el_state: deviceState(lookup.body), __el_decision: 'approve' },
      cookie,
    );
    expect(approved.body).toContain('all set');
  });
});
