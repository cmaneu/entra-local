import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEED } from '../../src/store/seed.js';
import type { CodeSender } from '../../src/identity/codeDelivery.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for self-service sign-up (spec 2026-12-05_40-external-id-self-service-signup): link visibility, `prompt=create`,
 * the e-mail → code → profile state machine in both sign-in modes, duplicates, expiry, state
 * integrity and revalidation of the client between steps. Driven in-process via `app.inject`.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = SEED.appSpaId;
const REDIRECT = SEED.spaRedirectUri;
const SCOPE = `openid profile offline_access api://${SPA}/${SEED.spaScopeValue}`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const SHORT_PASSWORD_ERROR = 'at least 8 characters';

let ctx: TestApp;
afterEach(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

function unescapeHtml(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Value of the first hidden/visible input with the given name. */
function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return unescapeHtml(m[1]!);
}

function simulatedCode(html: string): string {
  const m = /data-testid="el-simulated-code">(\d{6})</.exec(html);
  if (!m) throw new Error('simulated code not found');
  return m[1]!;
}

interface Pkce {
  verifier: string;
  challenge: string;
}
function pkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: s256(verifier) };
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

async function post(fields: Record<string, string>) {
  return ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: form(fields),
  });
}

/** The state carried by each step of a flow under test. */
interface Flow {
  state: string;
  ss?: string;
  pkce: Pkce;
}

/** Start sign-up via `prompt=create` and return the e-mail page + carried state. */
async function startViaPrompt(extra: Record<string, string> = {}) {
  const p = pkce();
  const res = await ctx.inject({
    method: 'GET',
    url: authorizeUrl({ prompt: 'create', ...extra }, p),
  });
  expect(res.statusCode).toBe(200);
  const flow: Flow = { state: inputValue(res.body, '__el_state'), pkce: p };
  return { res, flow };
}

/** Submit the e-mail step; returns the response and the next `__el_ss`. */
async function submitEmail(flow: Flow, email: string) {
  const res = await post({
    __el_state: flow.state,
    __el_flow: 'signup',
    __el_ss_step: 'email',
    __el_ss_email: email,
  });
  return res;
}

async function submitCode(flow: Flow, code: string) {
  return post({
    __el_state: flow.state,
    __el_flow: 'signup',
    __el_ss: flow.ss!,
    __el_ss_step: 'code',
    __el_code: code,
  });
}

async function submitProfile(flow: Flow, fields: Record<string, string> = {}) {
  return post({
    __el_state: flow.state,
    __el_flow: 'signup',
    __el_ss: flow.ss!,
    __el_ss_step: 'profile',
    __el_given: 'Nora',
    __el_surname: 'Newuser',
    ...fields,
  });
}

/** Run e-mail + code steps and return the profile page response plus the flow with `__el_ss`. */
async function reachProfile(email = 'Nora.Newuser@Example.test') {
  const { flow } = await startViaPrompt();
  const verifyPage = await submitEmail(flow, email);
  expect(verifyPage.statusCode).toBe(200);
  flow.ss = inputValue(verifyPage.body, '__el_ss');
  const profilePage = await submitCode(flow, simulatedCode(verifyPage.body));
  expect(profilePage.statusCode).toBe(200);
  expect(profilePage.body).toContain('name="__el_given"');
  flow.ss = inputValue(profilePage.body, '__el_ss');
  return { flow, profilePage };
}

async function redeem(code: string, verifier: string) {
  return ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: SPA,
      code_verifier: verifier,
    }),
  });
}

function decodeJwt(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('link visibility', () => {
  it('picker (few users): "Create one" only when the flag is on', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const on = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(on.body).toContain('data-testid="el-create-account"');
    expect(on.body).toContain('name="__el_flow" value="signup"');
    await ctx.close();

    ctx = await buildTestApp();
    const off = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(off.body).not.toContain('el-create-account');
    expect(off.body).not.toContain('__el_flow');
    expect(off.body).not.toContain('No account?');
  });

  it('picker (many-users view) shows the link when on, not when off', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    for (const n of ['c', 'd', 'e']) {
      ctx.app.store.users.create({
        tenantId: T,
        userPrincipalName: `${n}@x.test`,
        displayName: n,
      });
    }
    const on = await ctx.inject({ method: 'GET', url: authorizeUrl({ login_hint: 'a@b.test' }) });
    expect(on.body).toContain('name="__el_email"'); // many-users view
    expect(on.body).toContain('data-testid="el-create-account"');
    // The hint is carried so the sign-up e-mail step is prefilled.
    expect(on.body).toContain('name="__el_ss_email" value="a@b.test"');
  });

  it('password form shows the link when on, not when off', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true });
    const on = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(on.body).toContain('name="__el_password"');
    expect(on.body).toContain('data-testid="el-create-account"');
    await ctx.close();

    ctx = await buildTestApp({ requirePassword: true });
    const off = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    expect(off.body).toContain('name="__el_password"');
    expect(off.body).not.toContain('el-create-account');
  });
});

describe('prompt=create', () => {
  it('goes straight to sign-up when on, prefilled from login_hint', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'create', login_hint: 'hint@example.test' }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Create account');
    expect(res.body).toContain('name="__el_ss_email"');
    expect(inputValue(res.body, '__el_ss_email')).toBe('hint@example.test');
    expect(res.body).not.toContain('name="__el_user"');
  });

  it('skips SSO: an existing session does not auto-complete prompt=create', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const signIn = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_user: SEED.userAliceId,
    });
    expect(signIn.statusCode).toBe(302);
    const cookie = (signIn.headers['set-cookie'] as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'create' }),
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Create account');
  });

  it('is ignored when the flag is off (normal sign-in page)', async () => {
    ctx = await buildTestApp();
    const res = await ctx.inject({ method: 'GET', url: authorizeUrl({ prompt: 'create' }) });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('name="__el_user"');
    expect(res.body).not.toContain('Create account');
  });

  it('a forged __el_flow=signup POST is ignored when the flag is off', async () => {
    ctx = await buildTestApp();
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const before = ctx.app.store.users.count();
    const res = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_flow: 'signup',
      __el_ss_step: 'email',
      __el_ss_email: 'forged@example.test',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('name="__el_user"');
    expect(res.body).not.toContain('el-simulated-code');
    expect(ctx.app.store.users.count()).toBe(before);
  });
});

describe('happy path — account-picker mode', () => {
  it('creates the user, signs in and the code redeems at /token', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('Nora.Newuser@Example.test');
    const res = await submitProfile(flow);
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(new URL(REDIRECT).origin + '/');
    expect(loc.searchParams.get('state')).toBe('st1');
    expect(res.headers['set-cookie']).toBeDefined();

    const user = ctx.app.store.users.getByUpn('nora.newuser@example.test');
    expect(user).toBeDefined();
    expect(user!.mail).toBe('nora.newuser@example.test');
    expect(user!.displayName).toBe('Nora Newuser');
    expect(user!.givenName).toBe('Nora');
    expect(user!.surname).toBe('Newuser');
    expect(user!.accountEnabled).toBe(true);
    expect(user!.hasPassword).toBe(false);
    expect(user!.id).toMatch(/^[0-9a-f-]{36}$/);

    const token = await redeem(loc.searchParams.get('code')!, flow.pkce.verifier);
    expect(token.statusCode).toBe(200);
    const idToken = decodeJwt((token.json() as { id_token: string }).id_token);
    expect(idToken.preferred_username).toBe('nora.newuser@example.test');
    expect(idToken.oid).toBe(user!.id);
  });

  it('the entry link works and an explicit display name is kept', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const p = pkce();
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl({}, p) });
    const start = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_flow: 'signup',
      __el_ss_email: '',
    });
    expect(start.statusCode).toBe(200);
    expect(start.body).toContain('name="__el_ss_email"');
    const flow: Flow = { state: inputValue(start.body, '__el_state'), pkce: p };
    const verify = await submitEmail(flow, 'link@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const profile = await submitCode(flow, simulatedCode(verify.body));
    flow.ss = inputValue(profile.body, '__el_ss');
    expect(profile.body).not.toContain('name="__el_newpassword"');
    const done = await submitProfile(flow, { __el_displayname: 'Custom Name' });
    expect(done.statusCode).toBe(302);
    expect(ctx.app.store.users.getByUpn('link@example.test')!.displayName).toBe('Custom Name');
  });

  it('resend issues a new code that verifies', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const first = await submitEmail(flow, 'resend@example.test');
    flow.ss = inputValue(first.body, '__el_ss');
    const again = await post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss: flow.ss,
      __el_ss_step: 'resend',
    });
    expect(again.statusCode).toBe(200);
    const code = simulatedCode(again.body);
    flow.ss = inputValue(again.body, '__el_ss');
    const profile = await submitCode(flow, code);
    expect(profile.body).toContain('name="__el_given"');
  });

  it('wrong code re-renders the verify page with an error and creates nothing', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'wrong@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const code = simulatedCode(verify.body);
    const bad = code === '000000' ? '000001' : '000000';
    const res = await submitCode(flow, bad);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('incorrect');
    expect(res.body).not.toContain('name="__el_given"');
    expect(res.headers.location).toBeUndefined();
    expect(ctx.app.store.users.getByUpn('wrong@example.test')).toBeUndefined();
  });

  it('"Sign in instead" returns to sign-in with the e-mail as the hint', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const exists = await submitEmail(flow, 'ALICE@entralocal.dev');
    expect(exists.statusCode).toBe(200);
    expect(exists.body).toContain('An account with this email address already exists.');
    expect(exists.body).toContain('Sign in instead');
    const back = await post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss_step: 'signin',
      __el_ss_email: 'alice@entralocal.dev',
    });
    expect(back.statusCode).toBe(200);
    expect(back.body).toContain('name="__el_user"');
    expect(back.body).toContain('autofocus aria-current="true"');
  });
});

describe('happy path — password mode', () => {
  it('collects a password, creates the user and the new password signs in', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true });
    const { flow, profilePage } = await reachProfile('pw.user@example.test');
    expect(profilePage.body).toContain('name="__el_newpassword"');
    expect(profilePage.body).toContain('name="__el_confirm"');
    const res = await submitProfile(flow, {
      __el_newpassword: 'Sup3rSecret!',
      __el_confirm: 'Sup3rSecret!',
    });
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    const token = await redeem(loc.searchParams.get('code')!, flow.pkce.verifier);
    expect(token.statusCode).toBe(200);

    const user = ctx.app.store.users.getByUpn('pw.user@example.test')!;
    expect(user.hasPassword).toBe(true);
    expect(ctx.app.store.users.verifyPassword(user.id, 'Sup3rSecret!')).toBe(true);

    // The new account can sign in through the normal password form too.
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const signIn = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_username: 'pw.user@example.test',
      __el_password: 'Sup3rSecret!',
    });
    expect(signIn.statusCode).toBe(302);
  });

  it('rejects a short password and a mismatch, creating nothing', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true });
    const { flow } = await reachProfile('policy@example.test');
    const short = await submitProfile(flow, { __el_newpassword: 'short', __el_confirm: 'short' });
    expect(short.statusCode).toBe(200);
    expect(short.body).toContain(SHORT_PASSWORD_ERROR);
    expect(short.headers.location).toBeUndefined();
    const weakPw = SEED.userPassword.toLowerCase().replace(/[^a-z0-9]/g, '');
    const weak = await submitProfile(flow, { __el_newpassword: weakPw, __el_confirm: weakPw });
    expect(weak.statusCode).toBe(200);
    expect(weak.body).toContain('Password must contain 3 of the following');
    const mismatch = await submitProfile(flow, {
      __el_newpassword: 'LongEnough1',
      __el_confirm: 'LongEnough2',
    });
    expect(mismatch.statusCode).toBe(200);
    expect(mismatch.body).toContain('do not match');
    const none = await submitProfile(flow);
    expect(none.body).toContain(SHORT_PASSWORD_ERROR);
    expect(ctx.app.store.users.getByUpn('policy@example.test')).toBeUndefined();
    // The same verified state can still complete once the input is valid.
    const ok = await submitProfile(flow, {
      __el_newpassword: 'LongEnough1',
      __el_confirm: 'LongEnough1',
    });
    expect(ok.statusCode).toBe(302);
  });

  it('requires given name and surname', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('names@example.test');
    const res = await submitProfile(flow, { __el_given: ' ', __el_surname: '' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('given name and surname');
    expect(ctx.app.store.users.getByUpn('names@example.test')).toBeUndefined();
  });
});

describe('duplicates', () => {
  it('rejects an existing UPN in any case', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const res = await submitEmail(flow, 'AlIcE@EntraLocal.DEV');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('already exists');
    expect(res.body).not.toContain('el-simulated-code');
  });

  it('rejects an existing mail address (differing from the UPN) in any case', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'jdoe@corp.test',
      mail: 'John.Doe@Contoso.test',
      displayName: 'John Doe',
    });
    const { flow } = await startViaPrompt();
    const res = await submitEmail(flow, 'JOHN.DOE@contoso.TEST');
    expect(res.body).toContain('already exists');
  });

  it('re-checks duplicates at the final step', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('race@example.test');
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'race@example.test',
      displayName: 'Taken',
    });
    const res = await submitProfile(flow);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('already exists');
    expect(res.headers.location).toBeUndefined();
  });

  it('rejects an invalid e-mail address', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const res = await submitEmail(flow, 'not-an-email');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('valid email');
  });
});

describe('dotless e-mail addresses (parity with the e-mail step rule)', () => {
  it('signs up alice@localhost end to end with default config', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('alice@localhost');
    const res = await submitProfile(flow);
    expect(res.statusCode, res.body).toBe(302);
    const user = ctx.app.store.users.getByUpn('alice@localhost');
    expect(user).toBeDefined();
    expect(user!.mail).toBe('alice@localhost');
  });
});

describe('expiry', () => {
  it('rejects an expired code (10 min) but keeps the flow alive, then the whole state (15 min)', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'late@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const code = simulatedCode(verify.body);

    vi.setSystemTime(new Date('2026-12-05T10:11:00Z'));
    const expiredCode = await submitCode(flow, code);
    expect(expiredCode.statusCode).toBe(200);
    expect(expiredCode.body).toContain('expired');
    expect(expiredCode.body).not.toContain('name="__el_given"');

    // A resend within the state lifetime issues a fresh, valid code.
    const resend = await post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss: flow.ss,
      __el_ss_step: 'resend',
    });
    expect(resend.statusCode).toBe(200);
    const fresh = simulatedCode(resend.body);
    const freshSs = inputValue(resend.body, '__el_ss');

    vi.setSystemTime(new Date('2026-12-05T10:16:00Z'));
    const gone = await submitCode({ ...flow, ss: freshSs }, fresh);
    expect(gone.statusCode).toBe(400);
    expect(gone.body).toContain('expired');
    expect(ctx.app.store.users.getByUpn('late@example.test')).toBeUndefined();
  });
});

describe('single-use verification codes', () => {
  const resend = (flow: Flow) =>
    post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss: flow.ss!,
      __el_ss_step: 'resend',
    });

  it('refuses a replayed code: the same state + code is an incorrect code the second time', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'replay@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const code = simulatedCode(verify.body);
    const first = await submitCode(flow, code);
    expect(first.body).toContain('name="__el_given"');
    const replay = await submitCode(flow, code);
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toContain('That code is incorrect');
    expect(replay.body).not.toContain('name="__el_given"');
  });

  it('a resend supersedes the earlier code, and the fresh code still works', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'superseded@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const firstCode = simulatedCode(verify.body);
    const firstSs = flow.ss;
    const again = await resend(flow);
    expect(again.statusCode).toBe(200);
    const stale = await submitCode({ ...flow, ss: firstSs }, firstCode);
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toContain('That code is incorrect');
    expect(stale.body).not.toContain('name="__el_given"');
    const ok = await submitCode(
      { ...flow, ss: inputValue(again.body, '__el_ss') },
      simulatedCode(again.body),
    );
    expect(ok.body).toContain('name="__el_given"');
  });
});

describe('state integrity', () => {
  it('a tampered __el_ss is rejected with 400', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'tamper@example.test');
    const ss = inputValue(verify.body, '__el_ss');
    const [payload, sig] = ss.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...(JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as object),
        step: 'verified',
      }),
    ).toString('base64url');
    for (const bad of [`${forgedPayload}.${sig}`, 'garbage', `${payload}.AAAA`, '']) {
      const res = await submitProfile({ ...flow, ss: bad });
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
    }
    expect(ctx.app.store.users.getByUpn('tamper@example.test')).toBeUndefined();
  });

  it('a state signed at the e-mail step cannot skip the code step', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'skip@example.test');
    flow.ss = inputValue(verify.body, '__el_ss');
    const res = await submitProfile(flow);
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(ctx.app.store.users.getByUpn('skip@example.test')).toBeUndefined();
  });

  it('a missing __el_ss at a later step is rejected', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const res = await post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss_step: 'profile',
      __el_given: 'A',
      __el_surname: 'B',
      __el_ss_email: 'nostate@example.test',
    });
    expect(res.statusCode).toBe(400);
    expect(ctx.app.store.users.getByUpn('nostate@example.test')).toBeUndefined();
  });

  it('a tampered __el_state is rejected with 400', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const res = await post({
      __el_state: 'forged.payload',
      __el_flow: 'signup',
      __el_ss_step: 'email',
      __el_ss_email: 'x@example.test',
    });
    expect(res.statusCode).toBe(400);
  });

  it('a changed e-mail at the profile step is ignored (the verified address is used)', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('verified@example.test');
    const res = await submitProfile(flow, { __el_ss_email: 'attacker@example.test' });
    expect(res.statusCode).toBe(302);
    expect(ctx.app.store.users.getByUpn('verified@example.test')).toBeDefined();
    expect(ctx.app.store.users.getByUpn('attacker@example.test')).toBeUndefined();
  });

  it('removing the redirect URI or the client between steps yields 400', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await reachProfile('gone1@example.test');
    ctx.app.store.apps.removeRedirectUri(SPA, REDIRECT);
    const res = await submitProfile(flow);
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(ctx.app.store.users.getByUpn('gone1@example.test')).toBeUndefined();
    await ctx.close();

    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow: flow2 } = await reachProfile('gone2@example.test');
    ctx.app.store.apps.delete(SPA);
    const res2 = await submitProfile(flow2);
    expect(res2.statusCode).toBe(400);
    expect(ctx.app.store.users.getByUpn('gone2@example.test')).toBeUndefined();
  });
});

describe('escaping', () => {
  it('HTML-escapes the login_hint on the e-mail step and the e-mail on later pages', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const evil = '"><script>alert(1)</script>@x.test';
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'create', login_hint: evil }),
    });
    expect(res.body).not.toContain('<script>alert(1)</script>');
    expect(res.body).toContain('&lt;script&gt;');

    const { flow } = await startViaPrompt();
    const verify = await submitEmail(flow, 'a"b<i>@x.test');
    expect(verify.body).not.toContain('<i>');
    flow.ss = inputValue(verify.body, '__el_ss');
    const profile = await submitCode(flow, simulatedCode(verify.body));
    expect(profile.body).not.toContain('<i>');
    flow.ss = inputValue(profile.body, '__el_ss');
    const bad = await submitProfile(flow, {
      __el_given: '<b>x</b>',
      __el_surname: '',
    });
    expect(bad.body).not.toContain('<b>x</b>');
    expect(bad.body).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('flag off: nothing new is rendered or honoured', () => {
  /** Every marker introduced by self-service (links, flow fields, styles, copy). */
  const NEW_MARKERS = [
    '__el_flow',
    '__el_ss',
    'el-create-account',
    'No account?',
    'Create one',
    'linkbtn',
    'altform',
    'simmail',
    'button.secondary',
    'Forgot password',
  ];

  it('the picker (both views) and password form contain none of the new markers', async () => {
    const pages: string[] = [];
    ctx = await buildTestApp();
    pages.push((await ctx.inject({ method: 'GET', url: authorizeUrl() })).body);
    for (const n of ['c', 'd', 'e']) {
      ctx.app.store.users.create({ tenantId: T, userPrincipalName: `${n}@x.test`, displayName: n });
    }
    pages.push((await ctx.inject({ method: 'GET', url: authorizeUrl() })).body);
    await ctx.close();
    ctx = await buildTestApp({ requirePassword: true });
    pages.push((await ctx.inject({ method: 'GET', url: authorizeUrl() })).body);
    for (const html of pages) {
      expect(html).toContain('Sign in');
      for (const marker of NEW_MARKERS) expect(html, marker).not.toContain(marker);
    }
  });

  it('prompt=create with an existing SSO session auto-completes like any unknown prompt', async () => {
    ctx = await buildTestApp();
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const signIn = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_user: SEED.userAliceId,
    });
    const cookie = (signIn.headers['set-cookie'] as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const res = await ctx.inject({
      method: 'GET',
      url: authorizeUrl({ prompt: 'create' }),
      headers: { cookie },
    });
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.searchParams.get('code')).toMatch(/.+/);
    expect(loc.searchParams.get('state')).toBe('st1');
  });
});

describe('"Sign in instead" prefills the matched account\'s stored UPN', () => {
  async function signInInstead(email: string): Promise<string> {
    const { flow } = await startViaPrompt();
    const exists = await submitEmail(flow, email);
    expect(exists.body).toContain('already exists');
    const back = await post({
      __el_state: flow.state,
      __el_flow: 'signup',
      __el_ss_step: 'signin',
      __el_ss_email: inputValue(exists.body, '__el_ss_email'),
    });
    expect(back.statusCode).toBe(200);
    return back.body;
  }

  it('mixed-case UPN: the password form is prefilled with the stored case', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'Alice@Contoso.com',
      displayName: 'Mixed Case',
      password: 'Old-password1',
    });
    const body = await signInInstead('alice@contoso.com');
    expect(inputValue(body, '__el_username')).toBe('Alice@Contoso.com');
  });

  it('mixed-case UPN: the picker highlights the stored account', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'Alice@Contoso.com',
      displayName: 'Mixed Case',
    });
    const body = await signInInstead('ALICE@CONTOSO.COM');
    expect(body).toContain('autofocus aria-current="true"');
    expect(body).toContain('Alice@Contoso.com');
  });

  it('mail differing from the UPN: the stored UPN, not the mail, is the hint', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true, requirePassword: true });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'jdoe@corp.test',
      mail: 'John.Doe@Contoso.test',
      displayName: 'John Doe',
      password: 'Old-password1',
    });
    const body = await signInInstead('john.doe@contoso.test');
    expect(inputValue(body, '__el_username')).toBe('jdoe@corp.test');
    // The hinted username really signs in (exact UPN match).
    const page = await ctx.inject({ method: 'GET', url: authorizeUrl() });
    const ok = await post({
      __el_state: inputValue(page.body, '__el_state'),
      __el_username: 'jdoe@corp.test',
      __el_password: 'Old-password1',
    });
    expect(ok.statusCode).toBe(302);
  });
});

describe('code delivery seam', () => {
  it('records the page code in the admin outbox as a hosted signUp entry', async () => {
    ctx = await buildTestApp({ selfServiceSignUp: true });
    const { flow } = await startViaPrompt();
    const verifyPage = await submitEmail(flow, 'Nora.Newuser@Example.test');
    const code = simulatedCode(verifyPage.body);
    expect(code).toMatch(/^\d{6}$/);

    const outbox = await ctx.inject({
      method: 'GET',
      url: '/admin/api/outbox?to=nora.newuser@example.test',
    });
    expect(outbox.statusCode).toBe(200);
    const { value } = outbox.json<{ value: Record<string, unknown>[] }>();
    expect(value).toHaveLength(1);
    expect(value[0]).toMatchObject({
      requestType: 'signUp',
      channel: 'email',
      to: 'nora.newuser@example.test',
      code,
      clientId: SPA,
      surface: 'hosted',
    });
  });
});

describe('code delivery failure', () => {
  const senders: [string, CodeSender][] = [
    ['reports delivered:false', { send: () => Promise.resolve({ delivered: false, reason: 'x' }) }],
    ['throws', { send: () => Promise.reject(new Error('network down')) }],
  ];
  for (const [label, sender] of senders) {
    it(`shows the HTML error page when the sender ${label}`, async () => {
      ctx = await buildTestApp({ selfServiceSignUp: true }, { codeSender: sender });
      const { flow } = await startViaPrompt();
      const res = await submitEmail(flow, 'Nora.Newuser@Example.test');
      expect(res.statusCode).toBe(400);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.body).toContain('We could not send the verification code. Please try again.');
      expect(res.body).not.toContain('el-simulated-code');
    });
  }
});
