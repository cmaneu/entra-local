import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for password reset (spec 2026-12-05_40-external-id-password-reset): "Forgot password?" visibility matrix,
 * the e-mail → simulated code → new password state machine, state integrity, and that a successful
 * reset signs the user in. Driven in-process via `app.inject`.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = SEED.appSpaId;
const REDIRECT = SEED.spaRedirectUri;
const SCOPE = `openid profile offline_access api://${SPA}/${SEED.spaScopeValue}`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const ON = { requirePassword: true, passwordReset: true };
const ALICE = 'alice@entralocal.dev';
const NEW_PASSWORD = 'Brand-New-Pw1';

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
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

function simulatedCode(html: string): string {
  const m = /data-testid="el-simulated-code">(\d{6})</.exec(html);
  if (!m) throw new Error('simulated code not found');
  return m[1]!;
}

function authorizeUrl(challenge: string): string {
  return `${AUTHORIZE_PATH}?${new URLSearchParams({
    client_id: SPA,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
    state: 'st1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()}`;
}

const post = (fields: Record<string, string>) =>
  ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: new URLSearchParams(fields).toString(),
  });

interface Flow {
  state: string;
  ss?: string;
  verifier: string;
}

async function startFlow(): Promise<Flow> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const page = await ctx.inject({ method: 'GET', url: authorizeUrl(challenge) });
  expect(page.statusCode).toBe(200);
  return { state: inputValue(page.body, '__el_state'), verifier };
}

const submitEmail = (f: Flow, email: string) =>
  post({ __el_state: f.state, __el_flow: 'reset', __el_ss_step: 'email', __el_ss_email: email });
const submitCode = (f: Flow, code: string) =>
  post({
    __el_state: f.state,
    __el_flow: 'reset',
    __el_ss: f.ss!,
    __el_ss_step: 'code',
    __el_code: code,
  });
const submitPassword = (f: Flow, password: string, confirm = password) =>
  post({
    __el_state: f.state,
    __el_flow: 'reset',
    __el_ss: f.ss!,
    __el_ss_step: 'password',
    __el_newpassword: password,
    __el_confirm: confirm,
  });

/** Run the e-mail and code steps; returns the flow positioned at the new-password page. */
async function reachNewPassword(email = ALICE): Promise<Flow> {
  const f = await startFlow();
  const verify = await submitEmail(f, email);
  expect(verify.statusCode).toBe(200);
  f.ss = inputValue(verify.body, '__el_ss');
  const page = await submitCode(f, simulatedCode(verify.body));
  expect(page.body).toContain('name="__el_newpassword"');
  f.ss = inputValue(page.body, '__el_ss');
  return f;
}

const aliceId = SEED.userAliceId;
const passwordWorks = (password: string): boolean =>
  ctx.app.store.users.verifyPassword(aliceId, password);

describe('"Forgot password?" visibility', () => {
  const get = async (overrides: {
    requirePassword?: boolean;
    passwordReset?: boolean;
    selfServiceSignUp?: boolean;
  }) => {
    ctx = await buildTestApp(overrides);
    const f = await ctx.inject({ method: 'GET', url: authorizeUrl('c'.repeat(43)) });
    return f.body;
  };

  it('is rendered only with REQUIRE_PASSWORD and PASSWORD_RESET both on', async () => {
    const body = await get(ON);
    expect(body).toContain('data-testid="el-forgot-password"');
    expect(body).toContain('name="__el_flow"');
    expect(body).toContain('value="reset"');
  });

  it('is not rendered with REQUIRE_PASSWORD only, PASSWORD_RESET only, or neither', async () => {
    for (const overrides of [
      { requirePassword: true },
      { passwordReset: true },
      { requirePassword: true, selfServiceSignUp: true },
      {},
    ]) {
      const body = await get(overrides);
      for (const marker of [
        'Forgot password',
        'el-forgot-password',
        'value="reset"',
        '__el_flow',
        'altform',
      ]) {
        // The sign-up link legitimately uses the flow field and form styles.
        if ('selfServiceSignUp' in overrides && (marker === '__el_flow' || marker === 'altform'))
          continue;
        expect(body, marker).not.toContain(marker);
      }
      await ctx.close();
    }
    ctx = await buildTestApp();
  });

  it('with PASSWORD_RESET only (picker mode) the picker is unchanged', async () => {
    const body = await get({ passwordReset: true });
    expect(body).toContain('name="__el_user"');
    expect(body).not.toContain('linkbtn');
  });

  it('a forged __el_flow=reset POST re-renders sign-in with no state change when disabled', async () => {
    for (const overrides of [{ requirePassword: true }, { passwordReset: true }]) {
      ctx = await buildTestApp(overrides);
      const f = await startFlow();
      const before = ctx.app.store.users.getById(aliceId)!;
      const res = await submitEmail(f, ALICE);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('el-simulated-code');
      expect(res.body).not.toContain('Reset password');
      expect(res.body).toMatch(/__el_password|__el_user/);
      expect(ctx.app.store.users.getById(aliceId)).toEqual(before);
      expect(ctx.app.store.users.verifyPassword(aliceId, SEED.userPassword)).toBe(true);
      await ctx.close();
    }
    ctx = await buildTestApp();
  });
});

describe('e-mail step', () => {
  it('starts from the forgot button with the typed username prefilled', async () => {
    ctx = await buildTestApp(ON);
    const f = await startFlow();
    const res = await post({
      __el_state: f.state,
      __el_flow: 'reset',
      __el_username: 'typed@example.test',
      __el_password: 'whatever',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Reset password');
    expect(inputValue(res.body, '__el_ss_email')).toBe('typed@example.test');
  });

  it('says it could not find an unknown account and issues no code', async () => {
    ctx = await buildTestApp(ON);
    const res = await submitEmail(await startFlow(), 'nobody@example.test');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('We couldn&#39;t find an account with that email address.');
    expect(res.body).not.toContain('el-simulated-code');
  });

  it('does not offer reset for disabled accounts', async () => {
    ctx = await buildTestApp(ON);
    ctx.app.store.users.update(aliceId, { accountEnabled: false });
    const res = await submitEmail(await startFlow(), ALICE);
    expect(res.body).toContain('find an account');
    expect(res.body).not.toContain('el-simulated-code');
  });

  it('finds an account by UPN or mail, in any case', async () => {
    ctx = await buildTestApp(ON);
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: 'jdoe@corp.test',
      mail: 'John.Doe@Contoso.test',
      displayName: 'John Doe',
      password: 'Old-password1',
    });
    for (const email of ['ALICE@EntraLocal.DEV', 'JOHN.DOE@contoso.TEST', 'JDOE@corp.test']) {
      const res = await submitEmail(await startFlow(), email);
      expect(res.body).toContain('Verify your email');
      expect(simulatedCode(res.body)).toMatch(/^\d{6}$/);
    }
  });

  it('rejects an invalid e-mail address', async () => {
    ctx = await buildTestApp(ON);
    const res = await submitEmail(await startFlow(), 'nope');
    expect(res.body).toContain('valid email');
  });
});

describe('code and password steps', () => {
  it('rejects a wrong code without revealing the new-password page', async () => {
    ctx = await buildTestApp(ON);
    const f = await startFlow();
    const verify = await submitEmail(f, ALICE);
    f.ss = inputValue(verify.body, '__el_ss');
    const code = simulatedCode(verify.body);
    const res = await submitCode(f, code === '000000' ? '000001' : '000000');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('incorrect');
    expect(res.body).not.toContain('name="__el_newpassword"');
  });

  it('rejects skipping the code step (state signed at the e-mail step)', async () => {
    ctx = await buildTestApp(ON);
    const f = await startFlow();
    const verify = await submitEmail(f, ALICE);
    f.ss = inputValue(verify.body, '__el_ss');
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
    expect(passwordWorks(SEED.userPassword)).toBe(true);
  });

  it('rejects a tampered or missing __el_ss', async () => {
    ctx = await buildTestApp(ON);
    const f = await reachNewPassword();
    for (const bad of [`${f.ss!.split('.')[0]}.AAAA`, 'garbage', '']) {
      const res = await submitPassword({ ...f, ss: bad }, NEW_PASSWORD);
      expect(res.statusCode).toBe(400);
    }
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
  });

  it('a verified sign-up state cannot be replayed into the reset flow', async () => {
    ctx = await buildTestApp({ ...ON, selfServiceSignUp: true });
    const f = await startFlow();
    const verify = await post({
      __el_state: f.state,
      __el_flow: 'signup',
      __el_ss_step: 'email',
      __el_ss_email: 'fresh@example.test',
    });
    f.ss = inputValue(verify.body, '__el_ss');
    const profile = await post({
      __el_state: f.state,
      __el_flow: 'signup',
      __el_ss: f.ss,
      __el_ss_step: 'code',
      __el_code: simulatedCode(verify.body),
    });
    f.ss = inputValue(profile.body, '__el_ss');
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(400);
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
  });

  it('enforces the password policy (length, confirmation)', async () => {
    ctx = await buildTestApp(ON);
    const f = await reachNewPassword();
    const short = await submitPassword(f, 'short');
    expect(short.statusCode).toBe(200);
    expect(short.body).toContain('at least 8 characters');
    const weakPw = SEED.userPassword.toLowerCase().replace(/[^a-z0-9]/g, '');
    const weak = await submitPassword(f, weakPw);
    expect(weak.statusCode).toBe(200);
    expect(weak.body).toContain('Password must contain 3 of the following');
    const mismatch = await submitPassword(f, NEW_PASSWORD, 'Different-Pw1');
    expect(mismatch.body).toContain('do not match');
    expect(passwordWorks(SEED.userPassword)).toBe(true);
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
  });

  it('fails if the account was disabled before the final step', async () => {
    ctx = await buildTestApp(ON);
    const f = await reachNewPassword();
    ctx.app.store.users.update(aliceId, { accountEnabled: false });
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(400);
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
  });

  it('rejects the final step when the redirect URI was removed in between', async () => {
    ctx = await buildTestApp(ON);
    const f = await reachNewPassword();
    ctx.app.store.apps.removeRedirectUri(SPA, REDIRECT);
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(400);
    expect(passwordWorks(NEW_PASSWORD)).toBe(false);
  });

  it('success: new password verifies, the old one fails, and the user is signed in', async () => {
    ctx = await buildTestApp(ON);
    const f = await reachNewPassword('Alice@EntraLocal.dev');
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.searchParams.get('state')).toBe('st1');
    expect(res.headers['set-cookie']).toBeDefined();

    expect(passwordWorks(NEW_PASSWORD)).toBe(true);
    expect(passwordWorks(SEED.userPassword)).toBe(false);

    const token = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM_HEADERS,
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code: loc.searchParams.get('code')!,
        redirect_uri: REDIRECT,
        client_id: SPA,
        code_verifier: f.verifier,
      }).toString(),
    });
    expect(token.statusCode).toBe(200);
    const idToken = JSON.parse(
      Buffer.from(
        (token.json() as { id_token: string }).id_token.split('.')[1]!,
        'base64url',
      ).toString(),
    ) as { oid: string };
    expect(idToken.oid).toBe(aliceId);

    // And the normal password form accepts the new password.
    const f2 = await startFlow();
    const ok = await post({
      __el_state: f2.state,
      __el_username: ALICE,
      __el_password: NEW_PASSWORD,
    });
    expect(ok.statusCode).toBe(302);
  });
});

describe('single-use verification codes', () => {
  const resend = (f: Flow) =>
    post({ __el_state: f.state, __el_flow: 'reset', __el_ss: f.ss!, __el_ss_step: 'resend' });

  it('refuses a replayed code: the same state + code is an incorrect code the second time', async () => {
    ctx = await buildTestApp(ON);
    const f = await startFlow();
    const verify = await submitEmail(f, ALICE);
    f.ss = inputValue(verify.body, '__el_ss');
    const code = simulatedCode(verify.body);
    expect((await submitCode(f, code)).body).toContain('name="__el_newpassword"');
    const replay = await submitCode(f, code);
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toContain('That code is incorrect');
    expect(replay.body).not.toContain('name="__el_newpassword"');
  });

  it('a resend supersedes the earlier code, and the fresh code still works', async () => {
    ctx = await buildTestApp(ON);
    const f = await startFlow();
    const verify = await submitEmail(f, ALICE);
    f.ss = inputValue(verify.body, '__el_ss');
    const firstCode = simulatedCode(verify.body);
    const firstSs = f.ss;
    const again = await resend(f);
    expect(again.statusCode).toBe(200);
    const stale = await submitCode({ ...f, ss: firstSs }, firstCode);
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toContain('That code is incorrect');
    expect(stale.body).not.toContain('name="__el_newpassword"');
    const ok = await submitCode(
      { ...f, ss: inputValue(again.body, '__el_ss') },
      simulatedCode(again.body),
    );
    expect(ok.body).toContain('name="__el_newpassword"');
  });
});

describe('case and mail-vs-UPN matching', () => {
  const create = (upn: string, mail?: string) =>
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: upn,
      ...(mail ? { mail } : {}),
      displayName: 'Test User',
      password: 'Old-password1',
    });

  it('mixed-case UPN: reset by a differently-cased e-mail, then sign in with the stored UPN', async () => {
    ctx = await buildTestApp(ON);
    const user = create('Alice@Contoso.com');
    const f = await reachNewPassword('alice@contoso.com');
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(302);
    expect(ctx.app.store.users.verifyPassword(user.id, NEW_PASSWORD)).toBe(true);
    // The recent-accounts cookie records the stored UPN, not the typed e-mail.
    const cookies = (res.headers['set-cookie'] as string[]).join(';');
    expect(decodeURIComponent(cookies)).toContain('Alice@Contoso.com');
    const f2 = await startFlow();
    const ok = await post({
      __el_state: f2.state,
      __el_username: 'Alice@Contoso.com',
      __el_password: NEW_PASSWORD,
    });
    expect(ok.statusCode).toBe(302);
  });

  it('mail differing from the UPN: reset by mail updates that account and hints the UPN', async () => {
    ctx = await buildTestApp(ON);
    const user = create('jdoe@corp.test', 'John.Doe@Contoso.test');
    const f = await reachNewPassword('JOHN.DOE@contoso.test');
    const res = await submitPassword(f, NEW_PASSWORD);
    expect(res.statusCode).toBe(302);
    expect(ctx.app.store.users.verifyPassword(user.id, NEW_PASSWORD)).toBe(true);
    expect(decodeURIComponent((res.headers['set-cookie'] as string[]).join(';'))).toContain(
      'jdoe@corp.test',
    );
  });

  it('"Sign in" on the reset e-mail step hints the matched account\'s stored UPN', async () => {
    ctx = await buildTestApp(ON);
    create('Alice@Contoso.com', 'someone.else@contoso.test');
    for (const typed of ['alice@contoso.com', 'SOMEONE.ELSE@contoso.test']) {
      const f = await startFlow();
      const back = await post({
        __el_state: f.state,
        __el_flow: 'reset',
        __el_ss_step: 'signin',
        __el_ss_email: typed,
      });
      expect(back.statusCode).toBe(200);
      expect(inputValue(back.body, '__el_username')).toBe('Alice@Contoso.com');
    }
  });
});

describe('code delivery seam', () => {
  it('records the page code in the admin outbox as a hosted passwordReset entry', async () => {
    ctx = await buildTestApp(ON);
    const verify = await submitEmail(await startFlow(), ALICE);
    const code = simulatedCode(verify.body);
    expect(code).toMatch(/^\d{6}$/);

    const outbox = await ctx.inject({ method: 'GET', url: `/admin/api/outbox?to=${ALICE}` });
    expect(outbox.statusCode).toBe(200);
    const { value } = outbox.json<{ value: Record<string, unknown>[] }>();
    expect(value).toHaveLength(1);
    expect(value[0]).toMatchObject({
      requestType: 'passwordReset',
      channel: 'email',
      to: ALICE,
      code,
      clientId: SPA,
      surface: 'hosted',
    });
  });
});
