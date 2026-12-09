import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loadConfig.js';
import { createServer, type RunningServer } from '../../src/server.js';
import { SEED } from '../../src/store/seed.js';
import { launchBrowserContext } from '../helpers/msalDrivers.js';

/**
 * Native authentication with the official Microsoft SDK: `@azure/msal-browser` v4 custom-auth
 * (`CustomAuthPublicClientApplication`, installed as the `@azure/msal-browser-v4` alias because the
 * main `@azure/msal-browser` stays on v3). A static page loads the SDK's UMD bundle in headless
 * Chromium; the SDK calls the emulator's `initiate`/`challenge`/`token`, `signup/v1.0/*` and
 * `resetpassword/v1.0/*` endpoints cross-origin. Codes are read from the admin outbox.
 */

const TMP_DIR = fileURLToPath(new URL('../../data/.tmp/', import.meta.url));
const TENANT = '11111111-1111-1111-1111-111111111111';
const ALICE = 'alice@entralocal.dev';
const NEW_USER = 'sdk-new-user@example.com';
const NEW_USER_PASSWORD = 'Sdk-Sign-Up-Pw1';
const RESET_PASSWORD = 'Sdk-Reset-Pw-2';

let server: RunningServer;
let spa: HttpsServer;
let spaOrigin: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let ca: string;
const certDir = join(TMP_DIR, `e2e-native-sdk-${randomUUID()}`);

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

/** Latest code the emulator "sent" to `to` (admin outbox, TLS trusted via the emulator cert). */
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

/**
 * The page: wraps the SDK so the test can drive one step at a time. `step` calls a method on the
 * current flow state and classifies the SDK result into a serializable `{ kind, ... }`.
 */
function spaIndexHtml(authority: string, host: string): string {
  const scopes = ['openid', 'profile', 'offline_access'];
  return `<!doctype html><html><head><meta charset="utf-8"><title>native auth SDK</title></head>
<body>
<script src="/msal-custom-auth.js"></script>
<script>
const scopes = ${JSON.stringify(scopes)};
let app;
let state;
const kinds = [
  ['isCompleted', 'completed'], ['isPasswordRequired', 'passwordRequired'],
  ['isCodeRequired', 'codeRequired'], ['isAttributesRequired', 'attributesRequired'],
  ['isFailed', 'failed']
];
async function classify(result) {
  for (const [method, kind] of kinds) {
    if (typeof result[method] === 'function' && result[method]()) {
      if (result.state) state = result.state;
      const out = { kind };
      if (kind === 'failed') out.error = String((result.error && (result.error.errorData ? JSON.stringify(result.error.errorData) : result.error.message)) || 'unknown');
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
window.init = async () => {
  app = await msalCustomAuth.CustomAuthPublicClientApplication.create({
    auth: { clientId: ${JSON.stringify(SEED.appSpaId)}, authority: ${JSON.stringify(authority)}, knownAuthorities: [${JSON.stringify(host)}] },
    customAuth: { challengeTypes: ['password', 'oob', 'redirect'], authApiProxyUrl: ${JSON.stringify(authority)} },
    cache: { cacheLocation: 'sessionStorage' }
  });
  return true;
};
window.start = async (op, inputs) => classify(await app[op](inputs.scopes === 'default' ? { ...inputs, scopes } : inputs));
window.step = async (method, arg) => classify(await state[method](arg));
</script>
</body></html>`;
}

beforeAll(async () => {
  const emulatorPort = await getFreePort();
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
    DB_PATH: join(TMP_DIR, `e2e-native-sdk-${randomUUID()}.db`),
    REQUIRE_PASSWORD: 'true',
    SELF_SERVICE_SIGNUP: 'true',
    PASSWORD_RESET: 'true',
    NATIVE_AUTH: 'true',
  });
  server = await createServer(config);
  ca = readFileSync(join(certDir, 'cert.pem'), 'utf8');
  const key = readFileSync(join(certDir, 'key.pem'), 'utf8');

  const spaPort = await getFreePort();
  spaOrigin = `https://localhost:${spaPort}`;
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
  const indexHtml = spaIndexHtml(authority, new URL(server.origin).host);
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
// starts from a clean page: reload, clear the cache, create the SDK application again.
beforeEach(async () => {
  await page.goto(`${spaOrigin}/`, { waitUntil: 'load' });
  await page.evaluate('sessionStorage.clear(); localStorage.clear()');
  await page.reload({ waitUntil: 'load' });
  await page.evaluate('window.init()');
});

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await new Promise<void>((resolve) => (spa ? spa.close(() => resolve()) : resolve()));
  await server?.close();
  rmSync(certDir, { recursive: true, force: true });
});

interface StepResult {
  kind: string;
  error?: string;
  username?: string;
  idToken?: string;
  accessToken?: string;
  accessTokenError?: string;
}

type PageApi = {
  start(op: string, inputs: unknown): Promise<unknown>;
  step(method: string, arg: unknown): Promise<unknown>;
};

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

describe('native authentication with @azure/msal-browser v4 custom-auth', () => {
  it('signs in with a password', async () => {
    const first = await start('signIn', { username: ALICE, scopes: 'default' });
    expect(first.kind, JSON.stringify(first)).toBe('passwordRequired');
    const done = await step('submitPassword', SEED.userPassword);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    expect(done.username).toBe(ALICE);
    expect(done.idToken?.split('.')).toHaveLength(3);
    expect(done.accessTokenError).toBeUndefined();
    expect(done.accessToken?.split('.')).toHaveLength(3);
  });

  it('rejects a wrong password', async () => {
    await start('signIn', { username: ALICE, scopes: 'default' });
    const bad = await step('submitPassword', 'not-the-password');
    expect(bad.kind).toBe('failed');
  });

  it('signs up with e-mail, a one-time code from the outbox and a password', async () => {
    const first = await start('signUp', {
      username: NEW_USER,
      password: NEW_USER_PASSWORD,
      // The default sign-up flow collects givenName and surname.
      attributes: { givenName: 'Sdk', surname: 'User' },
    });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    const code = await lastCode(NEW_USER);
    const next = await step('submitCode', code);
    expect(['completed', 'passwordRequired'], JSON.stringify(next)).toContain(next.kind);
    if (next.kind === 'passwordRequired') {
      const done = await step('submitPassword', NEW_USER_PASSWORD);
      expect(done.kind, JSON.stringify(done)).toBe('completed');
    }
    // The new account signs in with its password.
    const signIn = await start('signIn', { username: NEW_USER, scopes: 'default' });
    expect(signIn.kind, JSON.stringify(signIn)).toBe('passwordRequired');
    const done = await step('submitPassword', NEW_USER_PASSWORD);
    expect(done.kind, JSON.stringify(done)).toBe('completed');
    expect(done.username?.toLowerCase()).toBe(NEW_USER);
  });

  it('resets the password with a code from the outbox, then signs in with the new one', async () => {
    const first = await start('resetPassword', { username: NEW_USER });
    expect(first.kind, JSON.stringify(first)).toBe('codeRequired');
    const code = await lastCode(NEW_USER);
    const need = await step('submitCode', code);
    expect(need.kind, JSON.stringify(need)).toBe('passwordRequired');
    const done = await step('submitNewPassword', RESET_PASSWORD);
    expect(done.kind, JSON.stringify(done)).toBe('completed');

    const signIn = await start('signIn', { username: NEW_USER, scopes: 'default' });
    expect(signIn.kind).toBe('passwordRequired');
    const ok = await step('submitPassword', RESET_PASSWORD);
    expect(ok.kind, JSON.stringify(ok)).toBe('completed');
  });
});
