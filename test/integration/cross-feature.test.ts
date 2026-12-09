import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';
import { MFA_APP, MFA_PASSWORD, MFA_REDIRECT, MFA_USER } from '../helpers/mfaDirectory.js';

/**
 * Features that meet on one authorization code: MFA (`amr`), `max_age` (`auth_time`) and
 * federation (`idp`). A federated sign-in is a complete first factor and never triggers MFA.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

async function start(): Promise<void> {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: Record<string, unknown>[];
    identityProviders?: unknown;
  };
  doc.identityProviders = [
    {
      id: 'google',
      type: 'google',
      profiles: [{ sub: 'g-1', email: 'ada.fed@gmail.test', givenName: 'Ada' }],
    },
  ];
  doc.userFlows[0]!.mfa = { required: true };
  doc.userFlows[0]!.identityProviders = ['google'];
  ctx = await buildTestApp({
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(doc, 'test-directory.json'),
  });
}

const unescape = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
const field = (html: string, name: string): string => {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescape(m[1]!);
};
const post = (fields: Record<string, string>) =>
  ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM,
    payload: new URLSearchParams(fields).toString(),
  });

async function redeem(location: string, verifier: string): Promise<Record<string, string>> {
  const res = await ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM,
    payload: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: MFA_APP,
      code: new URL(location).searchParams.get('code')!,
      redirect_uri: MFA_REDIRECT,
      code_verifier: verifier,
    }).toString(),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Record<string, string>;
}

async function authorize(extra: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const res = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: MFA_APP,
      response_type: 'code',
      redirect_uri: MFA_REDIRECT,
      scope: 'openid profile',
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256',
      ...extra,
    }).toString()}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return { html: res.body, verifier };
}

describe('MFA with max_age', () => {
  it('carries both auth_time and amr after the password and the e-mail code', async () => {
    await start();
    const before = Math.floor(Date.now() / 1000);
    const { html, verifier } = await authorize({ max_age: '3600' });
    const challenge = await post({
      __el_state: field(html, '__el_state'),
      __el_username: MFA_USER,
      __el_password: MFA_PASSWORD,
    });
    const code = /el-simulated-code">(\d{6})</.exec(challenge.body)![1]!;
    const done = await post({
      __el_state: field(html, '__el_state'),
      __el_mfa: field(challenge.body, '__el_mfa'),
      __el_mfa_step: 'verify',
      __el_mfa_code: code,
    });
    expect(done.statusCode).toBe(302);
    const id = decodeJwt((await redeem(done.headers.location as string, verifier)).id_token!);
    expect(id.amr).toEqual(['pwd', 'mfa']);
    expect(id.auth_time).toBeGreaterThanOrEqual(before);
    expect(id.auth_time).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

describe('federation with an MFA flow', () => {
  it('issues idp and no amr, and never challenges', async () => {
    await start();
    const { html, verifier } = await authorize();
    const href = unescape(/data-testid="el-idp-google" href="([^"]*)"/.exec(html)![1]!);
    const page = await ctx.inject({ method: 'GET', url: href });
    expect(page.statusCode).toBe(200);
    const res = await ctx.inject({
      method: 'POST',
      url: `/${T}/federation/google/simulate`,
      headers: FORM,
      payload: new URLSearchParams({
        __el_state: field(page.body, '__el_state'),
        __el_profile: 'g-1',
      }).toString(),
    });
    expect(res.statusCode).toBe(302);
    expect(res.body).not.toContain('__el_mfa');
    const tokens = await redeem(res.headers.location as string, verifier);
    const id = decodeJwt(tokens.id_token!);
    expect(id.idp).toBeDefined();
    expect(id.amr).toBeUndefined();
  });
});
