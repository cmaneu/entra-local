import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { CodeDeliveryRequest, CodeSender } from '../../src/identity/codeDelivery.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * A federated-only account signs in at its provider: it is never reachable through local
 * authentication (hosted e-mail OTP, hosted password reset, password sign-in by name, login_hint),
 * and an emailOtp app never completes sign-in with a password.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const OTP_APP = 'cccccccc-3333-0000-0000-000000000001';
const PWD_APP = 'cccccccc-3333-0000-0000-000000000002';
const REDIRECT = 'https://localhost:3000';
const FED = 'fed.only@example.dev';
const FED_SUB = 'sub-123';
const LOCAL = 'local@example.dev';
const TWIN = 'twin@example.dev';
const PASSWORD = 'Passw0rd!Passw0rd';
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

const directory = {
  version: 1,
  includeBuiltInSeed: false,
  tenant: { id: T, displayName: 'Contoso', domain: 'example.dev' },
  users: [
    {
      id: 'aaaaaaaa-3333-0000-0000-000000000001',
      userPrincipalName: LOCAL,
      mail: LOCAL,
      displayName: 'Local',
      password: PASSWORD,
      identities: [{ signInType: 'emailAddress', issuerAssignedId: LOCAL }],
    },
    {
      id: 'aaaaaaaa-3333-0000-0000-000000000002',
      userPrincipalName: FED,
      mail: FED,
      displayName: 'Federated',
      password: PASSWORD,
      identities: [{ signInType: 'federated', issuer: 'google.com', issuerAssignedId: FED_SUB }],
    },
    {
      id: 'aaaaaaaa-3333-0000-0000-000000000003',
      userPrincipalName: TWIN,
      mail: TWIN,
      displayName: 'Disabled local twin',
      accountEnabled: false,
      password: PASSWORD,
      identities: [{ signInType: 'emailAddress', issuerAssignedId: TWIN }],
    },
    {
      id: 'aaaaaaaa-3333-0000-0000-000000000004',
      userPrincipalName: 'twin.fed@example.dev',
      mail: TWIN,
      displayName: 'Federated twin',
      identities: [{ signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'sub-twin' }],
    },
  ],
  apps: [OTP_APP, PWD_APP].map((appId) => ({
    appId,
    displayName: appId,
    isConfidential: false,
    redirectUris: [{ uri: REDIRECT, type: 'spa' }],
  })),
  userFlows: [{ displayName: 'otp', applications: [OTP_APP], signInMethod: 'emailOtp' }],
};

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

const sent: CodeDeliveryRequest[] = [];
const sender: CodeSender = {
  send: (req) => {
    sent.push(req);
    return Promise.resolve({ delivered: true });
  },
};

async function boot() {
  sent.length = 0;
  ctx = await buildTestApp(
    {
      requirePassword: true,
      passwordReset: true,
      nativeAuth: true,
      seedFile: 'fed.json',
      directory: parseDirectory(directory, 'fed.json'),
    },
    { codeSender: sender },
  );
}

const hidden = (html: string, name: string): string => {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
};

const authorizeUrl = (appId: string, extra: Record<string, string> = {}): string =>
  `${AUTHORIZE_PATH}?${new URLSearchParams({
    client_id: appId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: 'openid profile',
    state: 's1',
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'plain',
    ...extra,
  }).toString()}`;

const post = (fields: Record<string, string>) =>
  ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: new URLSearchParams(fields).toString(),
  });

async function stateFor(appId: string): Promise<string> {
  const page = await ctx.inject({ method: 'GET', url: authorizeUrl(appId) });
  return hidden(page.body, '__el_state');
}

const NO_ACCOUNT = 'find an account with that email address';

describe('hosted email one-time passcode sign-in', () => {
  it('treats a federated-only account, and a federated twin of a disabled local user, as not found', async () => {
    await boot();
    const state = await stateFor(OTP_APP);
    const submit = (email: string) =>
      post({ __el_state: state, __el_flow: 'otp', __el_ss_step: 'email', __el_ss_email: email });
    for (const email of [FED, TWIN]) {
      const res = await submit(email);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(NO_ACCOUNT);
    }
    expect(sent).toHaveLength(0);

    const ok = await submit(LOCAL);
    expect(ok.body).not.toContain(NO_ACCOUNT);
    expect(sent).toHaveLength(1);
  });
});

describe('hosted password reset', () => {
  it('sends no code for a federated-only account or a federated twin of a disabled local user', async () => {
    await boot();
    const state = await stateFor(PWD_APP);
    const submit = (email: string) =>
      post({ __el_state: state, __el_flow: 'reset', __el_ss_step: 'email', __el_ss_email: email });
    for (const email of [FED, TWIN]) {
      const res = await submit(email);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(NO_ACCOUNT);
    }
    const ok = await submit(LOCAL);
    expect(ok.body).not.toContain(NO_ACCOUNT);
  });
});

describe('federated subject as a sign-in name', () => {
  it('does not resolve a federated subject, but resolves the account by UPN', async () => {
    await boot();
    const { users } = ctx.app.store;
    expect(users.findBySignInName(FED_SUB)).toBeUndefined();
    expect(users.findBySignInName(FED)?.userPrincipalName).toBe(FED);
    expect(users.findBySignInName(LOCAL)?.userPrincipalName).toBe(LOCAL);
  });

  it('rejects the hosted password sign-in typed with the subject', async () => {
    await boot();
    const state = await stateFor(PWD_APP);
    const bySub = await post({
      __el_state: state,
      __el_username: FED_SUB,
      __el_password: PASSWORD,
    });
    expect(bySub.statusCode).toBe(200);
    expect(bySub.headers.location).toBeUndefined();
    const byUpn = await post({ __el_state: state, __el_username: FED, __el_password: PASSWORD });
    expect(byUpn.statusCode).toBe(302);
  });

  it('does not let a login_hint carrying the subject match the SSO session', async () => {
    await boot();
    const state = await stateFor(PWD_APP);
    const signIn = await post({ __el_state: state, __el_username: FED, __el_password: PASSWORD });
    const cookie = String(signIn.headers['set-cookie']).split(';')[0]!;
    const silent = (hint: string) =>
      ctx.inject({
        method: 'GET',
        url: authorizeUrl(PWD_APP, { prompt: 'none', login_hint: hint }),
        headers: { cookie },
      });
    const bySub = await silent(FED_SUB);
    expect(new URL(String(bySub.headers.location)).searchParams.get('error')).toBe(
      'login_required',
    );
    const byUpn = await silent(FED);
    expect(new URL(String(byUpn.headers.location)).searchParams.get('code')).toBeTruthy();
  });
});

describe('emailOtp apps', () => {
  it('do not complete a hosted sign-in with a username and password', async () => {
    await boot();
    const state = await stateFor(OTP_APP);
    const res = await post({ __el_state: state, __el_username: LOCAL, __el_password: PASSWORD });
    expect(res.headers.location).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('name="__el_ss_step"');
  });
});
