import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { BrowserContext, Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/loadConfig.js';
import { createServer, type RunningServer } from '../../src/server.js';
import { SEED } from '../../src/store/seed.js';
import { launchBrowserContext } from '../helpers/msalDrivers.js';

/**
 * Real-MSAL end-to-end for self-service sign-up (spec 2026-12-05_40-external-id-self-service-signup): a static
 * `@azure/msal-browser` SPA calls `loginRedirect({ prompt: 'create' })`; Playwright completes the
 * emulator's sign-up (e-mail → simulated code → profile + password) and MSAL receives
 * JWKS-verifiable ID + access tokens for the newly created account. Password mode
 * (`REQUIRE_PASSWORD=true`) so every sign-up step is exercised.
 *
 * The OnOtpSend callout is on: a stub receiver in this process answers the documented response and
 * captures the payload, and the code is typed from that payload (not from the page or the outbox).
 */

const TMP_DIR = fileURLToPath(new URL('../../data/.tmp/', import.meta.url));
const TENANT = '11111111-1111-1111-1111-111111111111';

let server: RunningServer;
let spa: HttpsServer;
let spaOrigin: string;
let browser: Browser;
let context: BrowserContext;
let ca: string;
let receiver: HttpServer;
/** The `Authorization` header and parsed body of each callout the stub receiver got. */
const callouts: {
  authorization: string;
  body: {
    data: {
      otpContext: { onetimecode: string; identifier: string };
      authenticationContext: { requestType: string };
    };
  };
}[] = [];
const certDir = join(TMP_DIR, `e2e-signup-${randomUUID()}`);

/** Reserve a free TCP port (probe → close → reuse). */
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

/** GET over HTTPS returning parsed JSON (trusting the emulator's self-signed cert). */
function httpsGetJson<T>(url: string): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpsRequest(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', ca },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as T });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** The static SPA page: msal-browser drives loginRedirect → handleRedirectPromise → silent. */
function spaIndexHtml(
  clientId: string,
  authority: string,
  host: string,
  redirectUri: string,
): string {
  const scopes = ['openid', 'profile', 'offline_access', `api://${clientId}/${SEED.spaScopeValue}`];
  return `<!doctype html><html><head><meta charset="utf-8"><title>e2e SPA</title></head>
<body>
<script src="/msal-browser.min.js"></script>
<script>
window.__result = { status: "init" };
const config = {
  auth: {
    clientId: ${JSON.stringify(clientId)},
    authority: ${JSON.stringify(authority)},
    knownAuthorities: [${JSON.stringify(host)}],
    redirectUri: ${JSON.stringify(redirectUri)}
  },
  cache: { cacheLocation: "sessionStorage" }
};
const scopes = ${JSON.stringify(scopes)};
(async () => {
  try {
    const pca = new msal.PublicClientApplication(config);
    await pca.initialize();
    const resp = await pca.handleRedirectPromise();
    if (resp && resp.account) {
      const silent = await pca.acquireTokenSilent({ scopes, account: resp.account });
      window.__result = {
        status: "done",
        idToken: resp.idToken,
        accessToken: resp.accessToken,
        homeAccountId: resp.account.homeAccountId,
        username: resp.account.username,
        silentAccessToken: silent.accessToken,
        fromCache: silent.fromCache
      };
    } else if (pca.getAllAccounts().length === 0) {
      window.__result = { status: "redirecting" };
      await pca.loginRedirect({ scopes, prompt: "create" });
    }
  } catch (e) {
    window.__result = { status: "error", error: String((e && e.message) || e) };
  }
})();
</script>
</body></html>`;
}

beforeAll(async () => {
  // 0) The stub OnOtpSend receiver.
  receiver = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      callouts.push({
        authorization: req.headers.authorization ?? '',
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            '@odata.type': 'microsoft.graph.OnOtpSendResponseData',
            actions: [{ '@odata.type': 'microsoft.graph.OtpSend.continueWithDefaultBehavior' }],
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;

  // 1) Boot the emulator on a fixed free port so its issuer/origin match the bound port (MSAL
  //    authority validation compares the discovery issuer host:port against the authority).
  const emulatorPort = await getFreePort();
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    CONFIG_FILE: join(TMP_DIR, `${randomUUID()}.none.json`),
    HOST: 'localhost',
    PORT: String(emulatorPort),
    // Collapse all advertised origins onto the bound loopback origin so MSAL authority validation
    // (issuer host:port === authority) holds without local-domain DNS/cert in CI (#26 back-compat).
    PUBLIC_ORIGIN: `https://localhost:${emulatorPort}`,
    TENANT_ID: TENANT,
    TLS_ENABLED: 'true',
    TLS_CERT_DIR: certDir,
    DB_PATH: join(TMP_DIR, `e2e-signup-${randomUUID()}.db`),
    REQUIRE_PASSWORD: 'true',
    SELF_SERVICE_SIGNUP: 'true',
    OTP_SEND_CALLOUT_URL: `http://127.0.0.1:${receiverPort}/email/otp/callback`,
    OTP_SEND_CALLOUT_RESOURCE: `api://${SEED.appDaemonId}`,
  });
  server = await createServer(config);
  ca = readFileSync(join(certDir, 'cert.pem'), 'utf8');
  const key = readFileSync(join(certDir, 'key.pem'), 'utf8');

  // 2) Serve the SPA fixture over HTTPS on its own free port, reusing the emulator's cert (same CN).
  const spaPort = await getFreePort();
  spaOrigin = `https://localhost:${spaPort}`;
  const redirectUri = `${spaOrigin}/`;
  const authority = `${server.origin}/${TENANT}`;
  const emulatorHost = new URL(server.origin).host;
  const msalBundle = readFileSync(
    fileURLToPath(
      new URL('../../node_modules/@azure/msal-browser/lib/msal-browser.min.js', import.meta.url),
    ),
    'utf8',
  );
  const indexHtml = spaIndexHtml(SEED.appSpaId, authority, emulatorHost, redirectUri);

  spa = createHttpsServer({ key, cert: ca }, (req, res) => {
    if (req.url && req.url.startsWith('/msal-browser.min.js')) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(msalBundle);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  });
  await new Promise<void>((resolve) => spa.listen(spaPort, '127.0.0.1', resolve));

  // 3) Register the SPA fixture origin as a redirect URI for the seeded public SPA app.
  server.app.store.apps.addRedirectUri(SEED.appSpaId, redirectUri, 'spa');

  // 4) Launch a headless Chromium that trusts the self-signed certs.
  ({ browser, context } = await launchBrowserContext());
}, 60_000);

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await new Promise<void>((resolve) => (spa ? spa.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
  await server?.close();
  rmSync(certDir, { recursive: true, force: true });
});

const EMAIL = 'New.Person@Example.test';
const PASSWORD = 'Sup3rSecret!';

describe('real-MSAL self-service sign-up e2e (prompt=create)', () => {
  it('signs a new user up through the simulated e-mail code and returns verifiable tokens', async () => {
    const page = await context.newPage();
    await page.goto(`${spaOrigin}/`, { waitUntil: 'load' });

    // prompt=create lands directly on the sign-up e-mail step (no sign-in page, no SSO).
    await page.waitForSelector('input[name="__el_ss_email"]', { timeout: 30_000 });
    await page.fill('input[name="__el_ss_email"]', EMAIL);
    await page.click('button[type="submit"]:has-text("Next")');

    // The callout carried the code; type it from the receiver's captured payload.
    await page.waitForSelector('input[name="__el_code"]', { timeout: 15_000 });
    expect(callouts).toHaveLength(1);
    const callout = callouts[0]!;
    expect(callout.body.data.authenticationContext.requestType).toBe('signUp');
    expect(callout.body.data.otpContext.identifier).toBe(EMAIL.toLowerCase());
    const code = callout.body.data.otpContext.onetimecode;
    expect(code).toMatch(/^[0-9]{6}$/);
    // The simulated panel still shows the same code.
    expect((await page.textContent('[data-testid="el-simulated-code"]'))?.trim()).toBe(code);
    await page.fill('input[name="__el_code"]', code);
    await page.click('button[value="code"]');

    // Profile + password.
    await page.waitForSelector('input[name="__el_given"]', { timeout: 15_000 });
    await page.fill('input[name="__el_given"]', 'New');
    await page.fill('input[name="__el_surname"]', 'Person');
    await page.fill('input[name="__el_newpassword"]', PASSWORD);
    await page.fill('input[name="__el_confirm"]', PASSWORD);
    await page.click('button:has-text("Create account")');

    await page.waitForFunction(
      () => {
        const r = (globalThis as unknown as { __result?: { status?: string } }).__result;
        return r !== undefined && (r.status === 'done' || r.status === 'error');
      },
      { timeout: 30_000 },
    );
    const result = (await page.evaluate(
      () => (globalThis as unknown as { __result: Record<string, unknown> }).__result,
    )) as {
      status: string;
      error?: string;
      idToken?: string;
      accessToken?: string;
      username?: string;
    };

    expect(result.status, `MSAL error: ${result.error ?? ''}`).toBe('done');
    expect(result.username).toBe(EMAIL.toLowerCase());

    const user = server.app.store.users.getByUpn(EMAIL.toLowerCase());
    expect(user).toBeDefined();
    expect(user!.displayName).toBe('New Person');
    expect(server.app.store.users.verifyPassword(user!.id, PASSWORD)).toBe(true);
    expect(
      server.app.store.users
        .listIdentities(user!.id)
        .map((i) => [i.signInType, i.issuerAssignedId]),
    ).toEqual([['emailAddress', EMAIL.toLowerCase()]]);

    // The received tokens verify against the emulator's live JWKS.
    const { body: discovery } = await httpsGetJson<{ jwks_uri: string; issuer: string }>(
      `${server.origin}/${TENANT}/v2.0/.well-known/openid-configuration`,
    );
    const jwksPath = new URL(discovery.jwks_uri).pathname;
    const { body: jwksDoc } = await httpsGetJson<JSONWebKeySet>(`${server.origin}${jwksPath}`);
    const jwks = createLocalJWKSet(jwksDoc);

    // The callout token is the authentication-events service's app-only token for the receiver.
    const callToken = await jwtVerify(callouts[0]!.authorization.replace(/^Bearer /, ''), jwks);
    expect(callToken.payload.iss).toBe(discovery.issuer);
    expect(callToken.payload.aud).toBe(SEED.appDaemonId);
    expect(callToken.payload.azp).toBe('99045fe1-7639-4a75-9d4a-577b6ca3810f');

    const id = await jwtVerify(result.idToken as string, jwks);
    expect(id.payload.iss).toBe(discovery.issuer);
    expect(id.payload.aud).toBe(SEED.appSpaId);
    expect(id.payload.preferred_username).toBe(EMAIL.toLowerCase());
    expect(id.payload.oid).toBe(user!.id);

    const access = await jwtVerify(result.accessToken as string, jwks);
    expect(access.payload.scp).toContain(SEED.spaScopeValue);
    expect(access.payload.oid).toBe(user!.id);

    await page.close();
  }, 90_000);
});
