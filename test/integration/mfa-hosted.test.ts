import { createHash, randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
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
 * Hosted multifactor authentication: an app whose user flow sets `mfa.required` gets an e-mail
 * one-time-passcode challenge after the password, and its tokens carry `amr` with `mfa`.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

/** `mfa`: the flow's setting; `null` leaves the flow without one. */
async function start(mfa: unknown = { required: true }): Promise<void> {
  ctx = await buildTestApp({
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory: mfaDirectory(mfa),
  });
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const post = (fields: Record<string, string>) =>
  ctx.inject({ method: 'POST', url: AUTHORIZE_PATH, headers: FORM_HEADERS, payload: form(fields) });

function unescapeHtml(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescapeHtml(m[1]!);
}

interface Attempt {
  state: string;
  verifier: string;
}

async function authorize(clientId: string, redirect: string): Promise<Attempt> {
  const verifier = randomBytes(32).toString('base64url');
  const res = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: 'openid profile',
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return { state: inputValue(res.body, '__el_state'), verifier };
}

const signIn = (a: Attempt) =>
  post({ __el_state: a.state, __el_username: MFA_USER, __el_password: MFA_PASSWORD });

const simulatedCode = (html: string): string => /el-simulated-code">(\d{6})</.exec(html)![1]!;

const verify = (a: Attempt, mfa: string, code: string) =>
  post({ __el_state: a.state, __el_mfa: mfa, __el_mfa_step: 'verify', __el_mfa_code: code });

async function redeem(location: string, a: Attempt, clientId: string, redirect: string) {
  const code = new URL(location).searchParams.get('code')!;
  return ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirect,
      code_verifier: a.verifier,
    }),
  });
}

describe('hosted MFA', () => {
  it('asks for an e-mail code after the password, then issues tokens with amr pwd+mfa', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const challenge = await signIn(a);
    expect(challenge.statusCode).toBe(200);
    expect(challenge.body).toContain('name="__el_mfa_code"');
    expect(challenge.headers['set-cookie']).toBeUndefined();

    const code = simulatedCode(challenge.body);
    expect(ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]).toMatchObject({
      code,
      surface: 'hosted',
      requestType: 'signIn',
    });

    const verified = await verify(a, inputValue(challenge.body, '__el_mfa'), code);
    expect(verified.statusCode).toBe(302);
    expect(verified.headers['set-cookie']).toBeDefined();
    const tokens = await redeem(verified.headers.location as string, a, MFA_APP, MFA_REDIRECT);
    expect(tokens.statusCode, tokens.body).toBe(200);
    const body = tokens.json() as { id_token: string; access_token: string };
    expect(decodeJwt(body.id_token).amr).toEqual(['pwd', 'mfa']);
    expect(decodeJwt(body.access_token).amr).toEqual(['pwd', 'mfa']);
  });

  it('a wrong code re-renders the challenge and issues nothing; the right code still works', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const challenge = await signIn(a);
    const mfa = inputValue(challenge.body, '__el_mfa');
    const real = simulatedCode(challenge.body);
    const wrong = await verify(a, mfa, real === '000000' ? '111111' : '000000');
    expect(wrong.statusCode).toBe(200);
    expect(wrong.body).toContain('role="alert"');
    expect(wrong.headers.location).toBeUndefined();
    expect((await verify(a, mfa, real)).statusCode).toBe(302);
  });

  it('an expired code is replaced by a new one', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const challenge = await signIn(a);
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60_000;
    try {
      const expired = await verify(
        a,
        inputValue(challenge.body, '__el_mfa'),
        simulatedCode(challenge.body),
      );
      expect(expired.statusCode).toBe(200);
      expect(expired.body).toContain('expired');
      expect(expired.headers.location).toBeUndefined();
      const ok = await verify(a, inputValue(expired.body, '__el_mfa'), simulatedCode(expired.body));
      expect(ok.statusCode).toBe(302);
    } finally {
      Date.now = realNow;
    }
  });

  it('resend delivers a second code', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const first = await signIn(a);
    const resent = await post({
      __el_state: a.state,
      __el_mfa: inputValue(first.body, '__el_mfa'),
      __el_mfa_step: 'resend',
    });
    expect(resent.statusCode).toBe(200);
    expect(ctx.app.codeDelivery.outbox({ to: MFA_USER })).toHaveLength(2);
    const ok = await verify(a, inputValue(resent.body, '__el_mfa'), simulatedCode(resent.body));
    expect(ok.statusCode).toBe(302);
  });

  it('a tampered MFA state is rejected', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const res = await verify(a, 'bogus.state', '123456');
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });

  it('does not challenge an app outside the flow', async () => {
    await start();
    const plain = await authorize(PLAIN_APP, 'myapp://auth');
    expect((await signIn(plain)).statusCode).toBe(302);
  });

  it('does not challenge when the flow has no mfa setting', async () => {
    await start(null);
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const direct = await signIn(a);
    expect(direct.statusCode).toBe(302);
    const tokens = await redeem(direct.headers.location as string, a, MFA_APP, MFA_REDIRECT);
    expect(decodeJwt((tokens.json() as { id_token: string }).id_token).amr).toBeUndefined();
  });

  it('does not challenge with mfa.required false', async () => {
    await start({ required: false });
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    expect((await signIn(a)).statusCode).toBe(302);
  });

  it('a wrong password never reaches the challenge', async () => {
    await start();
    const a = await authorize(MFA_APP, MFA_REDIRECT);
    const res = await post({ __el_state: a.state, __el_username: MFA_USER, __el_password: 'nope' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('__el_mfa');
    expect(ctx.app.codeDelivery.outbox()).toHaveLength(0);
  });
});
