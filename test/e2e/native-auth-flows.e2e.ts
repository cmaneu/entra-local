import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loadConfig.js';
import { createServer, type RunningServer } from '../../src/server.js';
import { launchBrowserContext } from '../helpers/msalDrivers.js';

/**
 * Native authentication AND the browser redirect flow with the official Microsoft SDK, against one
 * External ID directory file: `@azure/msal-browser` v4 custom-auth (`CustomAuthPublicClientApplication`,
 * the `@azure/msal-browser-v4` alias) for the native calls, and the same application object's
 * `loginRedirect` for the hosted pages. Covers e-mail OTP sign-in, MFA (e-mail second factor),
 * sign-up with an attributes step and an extension attribute, and the realistic fallback: native
 * auth answers `redirect` and the app continues in the browser. Codes come from the admin outbox.
 *
 * The basic password / sign-up / reset cases live in `native-auth-sdk.e2e.ts`.
 */

const TMP_DIR = fileURLToPath(new URL('../../data/.tmp/', import.meta.url));
const TENANT = '11111111-1111-1111-1111-111111111111';
const EXTENSION_APP_ID = 'dddddddd-2222-0000-0000-000000000001';
const COMPANY_CLAIM = `extension_${EXTENSION_APP_ID.replaceAll('-', '')}_Company`;

/** Flow "signup" (attributes incl. an extension attribute, Google offered): sign-up, federated fallback. */
const APP_SIGNUP = 'cccccccc-2222-0000-0000-000000000001';
/** Flow with `signInMethod: emailOtp`. */
const APP_OTP = 'cccccccc-2222-0000-0000-000000000002';
/** Flow with `mfa: { required: true }`. */
const APP_MFA = 'cccccccc-2222-0000-0000-000000000003';

const PAT = { id: 'aaaaaaaa-2222-0000-0000-000000000001', upn: 'pat@contoso.test' };
const PAT_PASSWORD = 'Pat-Passw0rd!';
const OTTO = { id: 'aaaaaaaa-2222-0000-0000-000000000002', upn: 'otto@contoso.test' };
const FRED = { id: 'aaaaaaaa-2222-0000-0000-000000000003', upn: 'fred@gmail.test' };
/** A fresh address per call, so no test depends on what another one signed up or left in the outbox. */
const newUserEmail = (prefix: string): string =>
  `${prefix}-${randomUUID().slice(0, 8)}@contoso.test`;
const NEW_USER_PASSWORD = 'Nia-Sign-Up-Pw1';

let server: RunningServer;
let spa: HttpsServer;
let spaOrigin: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let ca: string;
const certDir = join(TMP_DIR, `e2e-native-flows-${randomUUID()}`);
const seedFile = join(TMP_DIR, `native-flows-${randomUUID()}.directory.json`);

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Newest code the emulator "sent" to `to` (admin outbox, TLS trusted via the emulator cert). */
function lastCode(to: string): Promise<string> {
  const u = new URL(`${server.origin}/admin/api/outbox?to=${encodeURIComponent(to)}`);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, ca },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          const [entry] = (JSON.parse(raw) as { value: { code: string }[] }).value;
          if (entry) resolve(entry.code);
          else reject(new Error(`no code was sent to ${to}`));
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** The directory file: one tenant, three apps (one user flow each) with an SPA redirect URI. */
function directory(redirectUri: string): unknown {
  const redirectUris = [{ uri: redirectUri, type: 'spa' }];
  return {
    version: 1,
    includeBuiltInSeed: false,
    tenant: { id: TENANT, displayName: 'Contoso Customers', domain: 'contoso.test' },
    extensionAppId: EXTENSION_APP_ID,
    customAttributes: [{ name: 'Company', dataType: 'string' }],
    identityProviders: [
      {
        id: 'google',
        type: 'google',
        profiles: [{ sub: 'g-fred', email: FRED.upn, name: 'Fred Federated' }],
      },
    ],
    userFlows: [
      {
        id: 'signup',
        displayName: 'Sign up and sign in',
        applications: [APP_SIGNUP],
        attributes: ['givenName', 'surname', 'Company'],
        identityProviders: ['google'],
      },
      {
        id: 'otp',
        displayName: 'E-mail one-time passcode',
        applications: [APP_OTP],
        attributes: ['givenName', 'surname'],
        signInMethod: 'emailOtp',
      },
      {
        id: 'mfa',
        displayName: 'Sign in with MFA',
        applications: [APP_MFA],
        attributes: ['givenName', 'surname'],
        mfa: { required: true, methods: ['email'] },
      },
    ],
    users: [
      {
        id: PAT.id,
        userPrincipalName: PAT.upn,
        mail: PAT.upn,
        displayName: 'Pat Password',
        givenName: 'Pat',
        surname: 'Password',
        password: PAT_PASSWORD,
      },
      // No password: signs in with an e-mail code only.
      {
        id: OTTO.id,
        userPrincipalName: OTTO.upn,
        mail: OTTO.upn,
        displayName: 'Otto Otp',
        givenName: 'Otto',
        surname: 'Otp',
      },
      // Federated-only: native authentication answers `redirect`.
      {
        id: FRED.id,
        userPrincipalName: FRED.upn,
        mail: FRED.upn,
        displayName: 'Fred Federated',
        givenName: 'Fred',
        surname: 'Federated',
        identities: [{ signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'g-fred' }],
      },
    ],
    apps: [
      {
        appId: APP_SIGNUP,
        displayName: 'Customers SPA',
        isConfidential: false,
        redirectUris,
        optionalClaims: { idToken: [{ name: COMPANY_CLAIM }], accessToken: [] },
      },
      { appId: APP_OTP, displayName: 'Passwordless SPA', isConfidential: false, redirectUris },
      { appId: APP_MFA, displayName: 'MFA SPA', isConfidential: false, redirectUris },
    ],
  };
}

/**
 * The page: wraps the SDK so the test can drive one step at a time. `step` calls a method on the
 * current flow state and classifies the SDK result into a serializable `{ kind, ... }`. The same
 * application object does the browser redirect (`startRedirect` / `finishRedirect`).
 */
function spaIndexHtml(authority: string, host: string, redirectUri: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>native auth SDK flows</title></head>
<body>
<script src="/msal-custom-auth.js"></script>
<script>
const scopes = ['openid', 'profile', 'offline_access'];
let app;
let state;
const kinds = [
  ['isCompleted', 'completed'], ['isPasswordRequired', 'passwordRequired'],
  ['isCodeRequired', 'codeRequired'], ['isAttributesRequired', 'attributesRequired'],
  ['isMfaRequired', 'mfaRequired'], ['isVerificationRequired', 'mfaVerificationRequired'],
  ['isAuthMethodRegistrationRequired', 'registrationRequired'], ['isFailed', 'failed']
];
async function classify(result) {
  for (const [method, kind] of kinds) {
    if (typeof result[method] === 'function' && result[method]()) {
      if (result.state) state = result.state;
      const out = { kind };
      if (kind === 'failed') {
        const e = result.error;
        out.error = String((e && (e.errorData ? JSON.stringify(e.errorData) : e.message)) || 'unknown');
        out.redirect = !!(e && typeof e.isRedirectRequired === 'function' && e.isRedirectRequired());
        out.redirectReason = e && e.errorData ? e.errorData.redirectReason : undefined;
        // The SDK's own classification of a rejected code (sign-in/up/reset: isInvalidCode, MFA: isIncorrectChallenge).
        out.invalidCode = !!(e && (
          (typeof e.isInvalidCode === 'function' && e.isInvalidCode()) ||
          (typeof e.isIncorrectChallenge === 'function' && e.isIncorrectChallenge())));
        out.errorCode = e && e.errorData ? e.errorData.error : undefined;
        out.subError = e && e.errorData ? e.errorData.subError : undefined;
      }
      if (kind === 'attributesRequired') out.requiredAttributes = result.state.getRequiredAttributes();
      if (kind === 'mfaRequired') out.authMethods = result.state.getAuthMethods();
      if (kind === 'mfaVerificationRequired') out.sentTo = result.state.getSentTo();
      if (kind === 'completed' && result.data && typeof result.data.getAccount === 'function') {
        const account = result.data.getAccount();
        const token = await result.data.getAccessToken({ forceRefresh: false, scopes });
        out.username = account.username;
        out.idToken = account.idToken;
        out.accessToken = token.data ? token.data.accessToken : undefined;
        out.accessTokenError = token.error ? String(token.error.message) : undefined;
      }
      return out;
    }
  }
  return { kind: 'unknown' };
}
window.init = async ({ clientId, capabilities }) => {
  app = await msalCustomAuth.CustomAuthPublicClientApplication.create({
    auth: { clientId, authority: ${JSON.stringify(authority)}, knownAuthorities: [${JSON.stringify(host)}], redirectUri: ${JSON.stringify(redirectUri)} },
    customAuth: { challengeTypes: ['password', 'oob', 'redirect'], authApiProxyUrl: ${JSON.stringify(authority)}, ...(capabilities ? { capabilities } : {}) },
    cache: { cacheLocation: 'sessionStorage' }
  });
  return true;
};
window.start = async (op, inputs) => classify(await app[op](inputs.scopes === 'default' ? { ...inputs, scopes } : inputs));
window.step = async (method, arg) => classify(await state[method](arg));
// Keep the current state so a step can be repeated on it later (a replay with the SDK's own state).
let kept;
window.keepState = () => { kept = state; return true; };
window.stepOnKept = async (method, arg) => classify(await kept[method](arg));
// Browser fallback: not awaited, the page navigates away to the hosted sign-in.
window.startRedirect = (loginHint) => { app.loginRedirect({ scopes, loginHint }); return true; };
window.finishRedirect = async () => {
  const resp = await app.handleRedirectPromise();
  if (!resp || !resp.account) return { kind: 'noResponse' };
  return { kind: 'completed', username: resp.account.username, idToken: resp.idToken, accessToken: resp.accessToken };
};
</script>
</body></html>`;
}

beforeAll(async () => {
  mkdirSync(TMP_DIR, { recursive: true });
  const emulatorPort = await getFreePort();
  const spaPort = await getFreePort();
  spaOrigin = `https://localhost:${spaPort}`;
  writeFileSync(seedFile, JSON.stringify(directory(`${spaOrigin}/`)));

  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.none.json`),
    HOST: 'localhost',
    PORT: String(emulatorPort),
    PUBLIC_ORIGIN: `https://localhost:${emulatorPort}`,
    TENANT_ID: TENANT,
    TLS_ENABLED: 'true',
    TLS_CERT_DIR: certDir,
    DB_PATH: join(TMP_DIR, `e2e-native-flows-${randomUUID()}.db`),
    SEED_FILE: seedFile,
    REQUIRE_PASSWORD: 'true',
    SELF_SERVICE_SIGNUP: 'true',
    NATIVE_AUTH: 'true',
  });
  server = await createServer(config);
  ca = readFileSync(join(certDir, 'cert.pem'), 'utf8');
  const key = readFileSync(join(certDir, 'key.pem'), 'utf8');

  const authority = `${server.origin}/${TENANT}`;
  const bundle = readFileSync(
    fileURLToPath(
      new URL(
        '../../node_modules/@azure/msal-browser-v4/lib/custom-auth-path/msal-custom-auth.js',
        import.meta.url,
      ),
    ),
    'utf8',
  );
  const indexHtml = spaIndexHtml(authority, new URL(server.origin).host, `${spaOrigin}/`);
  spa = createHttpsServer({ key, cert: ca }, (req, res) => {
    if (req.url?.startsWith('/msal-custom-auth.js')) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(bundle);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  });
  await new Promise<void>((resolve) => spa.listen(spaPort, '127.0.0.1', resolve));

  ({ browser, context } = await launchBrowserContext());
  page = await context.newPage();
}, 60_000);

// The SDK refuses a new flow while an account is cached (`user_already_signed_in`), so every test
// starts from a clean page: reload and clear the cache. Each test then creates the SDK application.
beforeEach(async () => {
  await page.goto(`${spaOrigin}/`, { waitUntil: 'load' });
  await page.evaluate('sessionStorage.clear(); localStorage.clear()');
  await page.reload({ waitUntil: 'load' });
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await new Promise<void>((resolve) => (spa ? spa.close(() => resolve()) : resolve()));
  await server?.close();
  rmSync(certDir, { recursive: true, force: true });
  rmSync(seedFile, { force: true });
});

interface StepResult {
  kind: string;
  error?: string;
  redirect?: boolean;
  redirectReason?: string;
  invalidCode?: boolean;
  errorCode?: string;
  subError?: string;
  requiredAttributes?: { name: string; required?: boolean }[];
  authMethods?: { id: string; challenge_type?: string; challenge_channel?: string }[];
  sentTo?: string;
  username?: string;
  idToken?: string;
  accessToken?: string;
  accessTokenError?: string;
}

type PageApi = {
  init(options: { clientId: string; capabilities?: string[] }): Promise<unknown>;
  start(op: string, inputs: unknown): Promise<unknown>;
  step(method: string, arg: unknown): Promise<unknown>;
  keepState(): boolean;
  stepOnKept(method: string, arg: unknown): Promise<unknown>;
  startRedirect(loginHint: string): boolean;
  finishRedirect(): Promise<unknown>;
};

async function initApp(clientId: string, capabilities?: string[]): Promise<void> {
  await page.evaluate((o) => (globalThis as unknown as PageApi).init(o), {
    clientId,
    capabilities,
  });
}

async function start(op: string, inputs: Record<string, unknown>): Promise<StepResult> {
  return page.evaluate(([o, i]) => (globalThis as unknown as PageApi).start(o, i), [
    op,
    inputs,
  ] as const) as Promise<StepResult>;
}

async function step(method: string, arg: unknown): Promise<StepResult> {
  return page.evaluate(([m, a]) => (globalThis as unknown as PageApi).step(m, a), [
    method,
    arg,
  ] as const) as Promise<StepResult>;
}

/** Repeat a step on the state saved by `keepState` (the SDK object of an earlier step). */
async function stepOnKept(method: string, arg: unknown): Promise<StepResult> {
  return page.evaluate(([m, a]) => (globalThis as unknown as PageApi).stepOnKept(m, a), [
    method,
    arg,
  ] as const) as Promise<StepResult>;
}

async function keepState(): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as PageApi).keepState());
}

/** The SDK recognises the failure as a rejected code, and the emulator answers `invalid_oob_value`. */
function expectInvalidCode(result: StepResult): void {
  expect(result.kind, JSON.stringify(result)).toBe('failed');
  expect(result.invalidCode, JSON.stringify(result)).toBe(true);
  expect(result.errorCode, JSON.stringify(result)).toBe('invalid_grant');
  expect(result.subError, JSON.stringify(result)).toBe('invalid_oob_value');
}

/** Password, then the SDK's MFA step with the e-mail code from the outbox. */
async function nativeMfaSignIn(): Promise<StepResult> {
  const first = await start('signIn', { username: PAT.upn, scopes: 'default' });
  expect(first.kind, JSON.stringify(first)).toBe('passwordRequired');
  const mfa = await step('submitPassword', PAT_PASSWORD);
  expect(mfa.kind, JSON.stringify(mfa)).toBe('mfaRequired');
  expect(mfa.authMethods).toHaveLength(1);
  expect(mfa.authMethods![0]).toMatchObject({ challenge_type: 'oob', challenge_channel: 'email' });
  const challenge = await step('requestChallenge', mfa.authMethods![0]!.id);
  expect(challenge.kind, JSON.stringify(challenge)).toBe('mfaVerificationRequired');
  const done = await step('submitChallenge', await lastCode(PAT.upn));
  expect(done.kind, JSON.stringify(done)).toBe('completed');
  return done;
}

describe('native authentication flows with @azure/msal-browser v4 custom-auth', () => {
  it('signs in with an e-mail one-time passcode (emailOtp flow)', async () => {
    await initApp(APP_OTP);
    const first = await start('signIn', { username: OTTO.upn, scopes: 'default' });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    const done = await step('submitCode', await lastCode(OTTO.upn));
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    expect(done.username).toBe(OTTO.upn);
    const id = decodeJwt(done.idToken!);
    expect(id.oid).toBe(OTTO.id);
    expect(id.aud).toBe(APP_OTP);
    expect(id.amr).toBeUndefined();
    expect(done.accessToken?.split('.')).toHaveLength(3);
  });

  it('rejects a wrong e-mail code', async () => {
    await initApp(APP_OTP);
    const first = await start('signIn', { username: OTTO.upn, scopes: 'default' });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    expectInvalidCode(await step('submitCode', '00000000'));
  });

  it('refuses an e-mail code that was already accepted when it is submitted again', async () => {
    await initApp(APP_OTP);
    const first = await start('signIn', { username: OTTO.upn, scopes: 'default' });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    await keepState();
    const code = await lastCode(OTTO.upn);
    const done = await step('submitCode', code);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    // The SDK object of the code step still holds its continuation token; the code is spent.
    expectInvalidCode(await stepOnKept('submitCode', code));
  });

  it('signs up without a password in an emailOtp app and signs in with a code', async () => {
    const email = newUserEmail('omar');
    await initApp(APP_OTP);
    const first = await start('signUp', { username: email });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    const attrs = await step('submitCode', await lastCode(email));
    expect(attrs.kind, JSON.stringify(attrs)).toBe('attributesRequired');
    const created = await step('submitAttributes', { givenName: 'Omar', surname: 'Otp' });
    expect(created.kind, JSON.stringify(created)).toBe('completed');
    const user = server.app.store.users.getByUpn(email);
    expect(user?.givenName).toBe('Omar');
    expect(user?.hasPassword).toBe(false);

    await page.evaluate('sessionStorage.clear(); localStorage.clear()');
    await initApp(APP_OTP);
    const signIn = await start('signIn', { username: email, scopes: 'default' });
    expect(signIn.kind, JSON.stringify(signIn)).toBe('codeRequired');
    const done = await step('submitCode', await lastCode(email));
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    expect(done.username).toBe(email);
    expect(decodeJwt(done.idToken!).oid).toBe(user?.id);
  });

  it('completes MFA with an e-mail code and the tokens carry amr mfa', async () => {
    await initApp(APP_MFA, ['mfa_required']);
    const done = await nativeMfaSignIn();
    const id = decodeJwt(done.idToken!);
    expect(id.oid).toBe(PAT.id);
    expect(id.aud).toBe(APP_MFA);
    expect(id.amr).toEqual(['pwd', 'mfa']);
    expect(decodeJwt(done.accessToken!).amr).toEqual(['pwd', 'mfa']);
  });

  it('rejects a wrong MFA code', async () => {
    await initApp(APP_MFA, ['mfa_required']);
    await start('signIn', { username: PAT.upn, scopes: 'default' });
    const mfa = await step('submitPassword', PAT_PASSWORD);
    expect(mfa.kind, JSON.stringify(mfa)).toBe('mfaRequired');
    const challenge = await step('requestChallenge', mfa.authMethods![0]!.id);
    expect(challenge.kind, JSON.stringify(challenge)).toBe('mfaVerificationRequired');
    expectInvalidCode(await step('submitChallenge', '00000000'));
  });

  it('answers the attributes step of sign-up with an extension attribute and puts it in the ID token', async () => {
    const email = newUserEmail('nia');
    await initApp(APP_SIGNUP);
    const first = await start('signUp', { username: email, password: NEW_USER_PASSWORD });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    const attrs = await step('submitCode', await lastCode(email));
    expect(attrs.kind, JSON.stringify(attrs)).toBe('attributesRequired');
    expect(attrs.requiredAttributes?.map((a) => a.name).sort()).toEqual(
      ['givenName', 'surname', COMPANY_CLAIM].sort(),
    );
    const created = await step('submitAttributes', {
      givenName: 'Nia',
      surname: 'Newcomer',
      [COMPANY_CLAIM]: 'Contoso Ltd',
    });
    expect(created.kind, JSON.stringify(created)).toBe('completed');

    const signIn = await start('signIn', { username: email, scopes: 'default' });
    expect(signIn.kind, JSON.stringify(signIn)).toBe('passwordRequired');
    const done = await step('submitPassword', NEW_USER_PASSWORD);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    const id = decodeJwt(done.idToken!);
    expect(id[COMPANY_CLAIM]).toBe('Contoso Ltd');
    const user = server.app.store.users.getByUpn(email);
    expect(user?.displayName).toBe('Nia Newcomer');
    expect(user?.givenName).toBe('Nia');
    expect(id.oid).toBe(user?.id);
  });
});

describe('fallback from native authentication to the browser redirect flow', () => {
  /** Waits for the SPA to be back at its redirect URI with a response, then reads it through the SDK. */
  async function finishRedirect(clientId: string): Promise<StepResult> {
    await page.waitForURL((u) => u.origin === spaOrigin && /[#?&]code=/.test(u.href), {
      timeout: 30_000,
    });
    await initApp(clientId);
    return page.evaluate(() =>
      (globalThis as unknown as PageApi).finishRedirect(),
    ) as Promise<StepResult>;
  }

  it('MFA app without the mfa_required capability: redirect, then loginRedirect with the MFA step on the hosted pages', async () => {
    // The native attempt with the capability gives the reference identity.
    await initApp(APP_MFA, ['mfa_required']);
    const native = decodeJwt((await nativeMfaSignIn()).idToken!);
    await page.evaluate('sessionStorage.clear(); localStorage.clear()');

    await initApp(APP_MFA); // no capabilities
    const attempt = await start('signIn', { username: PAT.upn, scopes: 'default' });
    expect(attempt.kind, JSON.stringify(attempt)).toBe('failed');
    expect(attempt.redirect, JSON.stringify(attempt)).toBe(true);

    await page.evaluate((hint) => (globalThis as unknown as PageApi).startRedirect(hint), PAT.upn);
    await page.waitForSelector('#el-password', { timeout: 30_000 });
    expect(await page.inputValue('#el-username')).toBe(PAT.upn);
    await page.fill('#el-password', PAT_PASSWORD);
    await page.click('button[type="submit"]:has-text("Sign in")');
    await page.waitForSelector('input[name="__el_mfa_code"]', { timeout: 15_000 });
    await page.fill('input[name="__el_mfa_code"]', await lastCode(PAT.upn));
    await page.click('button[value="verify"]');

    const done = await finishRedirect(APP_MFA);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    expect(done.username).toBe(PAT.upn);
    const id = decodeJwt(done.idToken!);
    expect(id.oid).toBe(PAT.id);
    expect(id.oid).toBe(native.oid);
    expect(id.sub).toBe(native.sub);
    expect(id.amr).toEqual(['pwd', 'mfa']);
    expect(done.accessToken?.split('.')).toHaveLength(3);
  });

  it('federated-only user: native answers redirect, loginRedirect continues with the simulated provider', async () => {
    await initApp(APP_SIGNUP);
    const attempt = await start('signIn', { username: FRED.upn, scopes: 'default' });
    expect(attempt.kind, JSON.stringify(attempt)).toBe('failed');
    expect(attempt.redirect, JSON.stringify(attempt)).toBe(true);

    await page.evaluate((hint) => (globalThis as unknown as PageApi).startRedirect(hint), FRED.upn);
    await page.waitForSelector('[data-testid="el-idp-google"]', { timeout: 30_000 });
    await page.click('[data-testid="el-idp-google"]');
    await page.waitForSelector('[data-testid="el-fed-profile"]', { timeout: 15_000 });
    await page.click('[data-testid="el-fed-profile"]');

    const done = await finishRedirect(APP_SIGNUP);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    const id = decodeJwt(done.idToken!);
    expect(id.oid).toBe(FRED.id);
    expect(id.idp).toBe('google.com');
    expect(id.aud).toBe(APP_SIGNUP);
    expect(done.accessToken?.split('.')).toHaveLength(3);
  });
});
