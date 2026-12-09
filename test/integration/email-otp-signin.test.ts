import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { CodeDeliveryRequest, CodeSender } from '../../src/identity/codeDelivery.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for the "Email with one-time passcode" sign-in method: a user flow with
 * `signInMethod: "emailOtp"` swaps the hosted password/picker page for e-mail -> code -> signed in,
 * sends the code through the delivery seam (OnOtpSend callout included) and makes native
 * authentication choose `oob`.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const OTP_APP = 'cccccccc-2222-0000-0000-000000000001';
const PWD_APP = 'cccccccc-2222-0000-0000-000000000002';
const REDIRECT = 'https://localhost:3000';
const USER = 'otp.user@example.dev';
const SCOPE = 'openid profile';
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

function doc(method: 'emailOtp' | 'emailPassword'): Record<string, unknown> {
  const app = (appId: string, name: string) => ({
    appId,
    displayName: name,
    isConfidential: false,
    redirectUris: [{ uri: REDIRECT, type: 'spa' }],
  });
  return {
    version: 1,
    includeBuiltInSeed: false,
    tenant: { id: T, displayName: 'Contoso', domain: 'example.dev' },
    users: [
      {
        id: 'aaaaaaaa-2222-0000-0000-000000000001',
        userPrincipalName: USER,
        mail: USER,
        displayName: 'Otp User',
        password: 'Passw0rd!Passw0rd',
        identities: [{ signInType: 'emailAddress', issuerAssignedId: USER }],
      },
    ],
    apps: [app(OTP_APP, 'Otp app'), app(PWD_APP, 'Password app')],
    userFlows: [{ displayName: 'otp', applications: [OTP_APP], signInMethod: method }],
  };
}

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

const sent: CodeDeliveryRequest[] = [];
const recordingSender: CodeSender = {
  send: (req) => {
    sent.push(req);
    return Promise.resolve({ delivered: true });
  },
};

async function boot(
  method: 'emailOtp' | 'emailPassword' = 'emailOtp',
  overrides: Parameters<typeof buildTestApp>[0] = {},
) {
  sent.length = 0;
  ctx = await buildTestApp(
    {
      nativeAuth: true,
      seedFile: 'otp.json',
      directory: parseDirectory(doc(method), 'otp.json'),
      ...overrides,
    },
    { codeSender: recordingSender },
  );
}

function hidden(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

const authorizeUrl = (appId = OTP_APP, extra: Record<string, string> = {}): string =>
  `${AUTHORIZE_PATH}?${new URLSearchParams({
    client_id: appId,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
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

/** Entry page -> e-mail step; returns the verify page and the carried state. */
async function requestCode(email = USER) {
  const entry = await ctx.inject({ method: 'GET', url: authorizeUrl() });
  const state = hidden(entry.body, '__el_state');
  const verify = await post({
    __el_state: state,
    __el_flow: 'otp',
    __el_ss_step: 'email',
    __el_ss_email: email,
  });
  return { entry, state, verify };
}

describe('hosted email one-time passcode sign-in', () => {
  it('shows the e-mail page (no password or picker), prefilled from login_hint', async () => {
    await boot();
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl(OTP_APP, { login_hint: USER }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('name="__el_flow" value="otp"');
    expect(res.body).toContain(`value="${USER}"`);
    expect(res.body).not.toContain('__el_password');
    expect(res.body).not.toContain('Already have an account');
  });

  it('e-mail -> code -> signed in: delivers a signIn code and redirects with an auth code', async () => {
    await boot();
    const { state, verify } = await requestCode();
    expect(verify.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ requestType: 'signIn', to: USER, surface: 'hosted' });

    const res = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: sent[0]!.code,
    });
    expect(res.statusCode).toBe(302);
    const loc = new URL(String(res.headers.location));
    expect(loc.searchParams.get('state')).toBe('s1');
    expect(String(res.headers['set-cookie'])).toContain('el_session=');

    // The code redeems for tokens of that user.
    const tok = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code: loc.searchParams.get('code')!,
        redirect_uri: REDIRECT,
        client_id: OTP_APP,
        code_verifier: 'x'.repeat(43),
      }).toString(),
    });
    expect(tok.statusCode).toBe(200);
  });

  it('a code is single-use: replaying it re-renders the page with the wrong-code error', async () => {
    await boot();
    const { state, verify } = await requestCode();
    const fields = {
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: sent[0]!.code,
    };
    expect((await post(fields)).statusCode).toBe(302);
    const replay = await post(fields);
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toContain('That code is incorrect');
    expect(replay.headers.location).toBeUndefined();
  });

  it('a resend invalidates the code before it', async () => {
    await boot();
    const { state, verify } = await requestCode();
    const firstCode = sent[0]!.code;
    const resent = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'resend',
    });
    expect(sent).toHaveLength(2);
    const stale = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: firstCode,
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toContain('That code is incorrect');
    const ok = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(resent.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: sent[1]!.code,
    });
    expect(ok.statusCode).toBe(302);
  });

  it('shows the simulated code on the page', async () => {
    await boot();
    const { verify } = await requestCode();
    expect(verify.body).toContain('data-testid="el-simulated-code"');
  });

  it('a wrong code re-renders with an error and issues no session', async () => {
    await boot();
    const { state, verify } = await requestCode();
    const wrong = sent[0]!.code === '000000' ? '111111' : '000000';
    const res = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: wrong,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('incorrect');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('an unknown e-mail is rejected without sending a code', async () => {
    await boot();
    const { verify } = await requestCode('nobody@example.dev');
    expect(verify.statusCode).toBe(200);
    expect(verify.body).toContain('find an account');
    expect(sent).toHaveLength(0);
  });

  it('a tampered state is rejected', async () => {
    await boot();
    const { state } = await requestCode();
    const res = await post({
      __el_state: state,
      __el_flow: 'otp',
      __el_ss: 'forged.value',
      __el_ss_step: 'code',
      __el_code: '123456',
    });
    expect(res.statusCode).toBe(400);
  });

  it('a failing sender surfaces an error instead of the code page', async () => {
    await boot();
    ctx.app.codeDelivery.deliverCode = () => Promise.resolve({ delivered: false, reason: 'down' });
    const { verify } = await requestCode();
    expect(verify.statusCode).toBe(400);
  });

  it('apps outside the flow, and flows on emailPassword, keep the normal sign-in page', async () => {
    await boot();
    const other = await ctx.inject({ method: 'GET', url: authorizeUrl(PWD_APP) });
    expect(other.body).not.toContain('name="__el_flow" value="otp"');
    await ctx.close();
    await boot('emailPassword');
    const same = await ctx.inject({ method: 'GET', url: authorizeUrl(OTP_APP) });
    expect(same.body).not.toContain('name="__el_flow" value="otp"');
  });

  it('ignores the otp marker for an app that is not in an emailOtp flow', async () => {
    await boot('emailPassword');
    const entry = await ctx.inject({ method: 'GET', url: authorizeUrl(OTP_APP) });
    const res = await post({
      __el_state: hidden(entry.body, '__el_state'),
      __el_flow: 'otp',
      __el_ss_step: 'email',
      __el_ss_email: USER,
    });
    expect(sent).toHaveLength(0);
    expect(res.body).not.toContain('el-simulated-code');
  });
});

describe('sign-up from the hosted e-mail OTP page', () => {
  const NEW_USER = 'new.user@example.dev';

  /** Redeem a redirect's auth code (plain PKCE) for tokens. */
  async function redeem(location: string) {
    return ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code: new URL(location).searchParams.get('code')!,
        redirect_uri: REDIRECT,
        client_id: OTP_APP,
        code_verifier: 'x'.repeat(43),
      }).toString(),
    });
  }

  it('offers a create-account link when self-service sign-up is on, and not when it is off', async () => {
    await boot('emailOtp', { selfServiceSignUp: true });
    const on = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(on.body).toContain('data-testid="el-create-account"');
    expect(on.body).toContain('name="__el_flow" value="signup"');
    // The e-mail step's error re-render keeps the link.
    const typo = await post({
      __el_state: hidden(on.body, '__el_state'),
      __el_flow: 'otp',
      __el_ss_step: 'email',
      __el_ss_email: 'nobody@example.dev',
    });
    expect(typo.body).toContain('data-testid="el-create-account"');
    await ctx.close();

    await boot('emailOtp', { selfServiceSignUp: false });
    const off = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(off.statusCode).toBe(200);
    expect(off.body).not.toContain('el-create-account');
    expect(off.body).not.toContain('name="__el_flow" value="signup"');
  });

  it('signs up without a password (REQUIRE_PASSWORD on), then signs in', async () => {
    await boot('emailOtp', { selfServiceSignUp: true, requirePassword: true });
    const entry = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const state = hidden(entry.body, '__el_state');

    // The link resumes the same authorize state in the sign-up flow.
    const emailPage = await post({ __el_state: state, __el_flow: 'signup' });
    expect(emailPage.statusCode).toBe(200);
    const verify = await post({
      __el_state: state,
      __el_flow: 'signup',
      __el_ss_step: 'email',
      __el_ss_email: NEW_USER,
    });
    expect(verify.statusCode).toBe(200);
    expect(sent.at(-1)).toMatchObject({ requestType: 'signUp', to: NEW_USER });
    const profile = await post({
      __el_state: state,
      __el_flow: 'signup',
      __el_ss: hidden(verify.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: sent.at(-1)!.code,
    });
    expect(profile.statusCode).toBe(200);
    expect(profile.body).not.toContain('__el_password');

    const done = await post({
      __el_state: state,
      __el_flow: 'signup',
      __el_ss: hidden(profile.body, '__el_ss'),
      __el_ss_step: 'profile',
      __el_given: 'New',
      __el_surname: 'User',
    });
    expect(done.statusCode, done.body).toBe(302);
    expect((await redeem(String(done.headers.location))).statusCode).toBe(200);
    expect(ctx.app.store.users.findByEmail(NEW_USER)!.hasPassword).toBe(false);

    // The new account then signs in through the e-mail code.
    const { state: s2, verify: v2 } = await requestCode(NEW_USER);
    const signedIn = await post({
      __el_state: s2,
      __el_flow: 'otp',
      __el_ss: hidden(v2.body, '__el_ss'),
      __el_ss_step: 'code',
      __el_code: sent.at(-1)!.code,
    });
    expect(signedIn.statusCode).toBe(302);
  });
});

describe('native authentication on an emailOtp flow', () => {
  const nativePost = (url: string, fields: Record<string, string>) =>
    ctx.inject({
      method: 'POST',
      url,
      headers: FORM_HEADERS,
      payload: new URLSearchParams(fields).toString(),
    });

  it('offers oob even though the account has a password', async () => {
    await boot();
    const init = await nativePost(INITIATE_PATH, {
      client_id: OTP_APP,
      username: USER,
      challenge_type: 'password oob redirect',
    });
    expect(init.statusCode).toBe(200);
    const ch = await nativePost(CHALLENGE_PATH, {
      client_id: OTP_APP,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
      challenge_type: 'password oob redirect',
    });
    expect(ch.json()).toMatchObject({ challenge_type: 'oob' });
    expect(sent[0]).toMatchObject({ requestType: 'signIn', surface: 'native' });
  });

  it('the oob grant issues tokens without amr; the code is single-use', async () => {
    await boot();
    const types = 'password oob redirect';
    const init = await nativePost(INITIATE_PATH, {
      client_id: OTP_APP,
      username: USER,
      challenge_type: types,
    });
    const ch = await nativePost(CHALLENGE_PATH, {
      client_id: OTP_APP,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
      challenge_type: types,
    });
    const token = (ch.json() as { continuation_token: string }).continuation_token;
    const redeem = () =>
      nativePost(TOKEN_PATH, {
        client_id: OTP_APP,
        continuation_token: token,
        grant_type: 'oob',
        oob: sent[0]!.code,
        scope: SCOPE,
      });
    const ok = await redeem();
    expect(ok.statusCode, ok.body).toBe(200);
    const body = ok.json() as { id_token: string; access_token: string };
    expect(decodeJwt(body.id_token).preferred_username).toBe(USER);
    expect(decodeJwt(body.id_token)).not.toHaveProperty('amr');
    expect(decodeJwt(body.access_token)).not.toHaveProperty('amr');

    const replay = await redeem();
    expect(replay.statusCode).toBe(400);
    expect(replay.json()).toMatchObject({
      error: 'invalid_grant',
      error_codes: [50181],
      suberror: 'invalid_oob_value',
    });
  });

  it('still chooses password for an app outside the flow', async () => {
    await boot();
    const init = await nativePost(INITIATE_PATH, {
      client_id: PWD_APP,
      username: USER,
      challenge_type: 'password oob redirect',
    });
    const ch = await nativePost(CHALLENGE_PATH, {
      client_id: PWD_APP,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
      challenge_type: 'password oob redirect',
    });
    expect(ch.json()).toMatchObject({ challenge_type: 'password' });
  });
});
