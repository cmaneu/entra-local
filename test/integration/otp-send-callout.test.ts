import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { servicePrincipalObjectId } from '../../src/tokens/claims.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for the OnOtpSend callout (spec 2026-12-06_40-external-id-otp-send-callout): a real `node:http` receiver on
 * 127.0.0.1 scripted per test, the app driven in-process through the native-authentication API and
 * the hosted pages.
 */

const T = TEST_TENANT_ID;
const EVENTS_APP_ID = '99045fe1-7639-4a75-9d4a-577b6ca3810f';
const KEYS_PATH = `/${T}/discovery/v2.0/keys`;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const SU = `/${T}/signup/v1.0`;
const RP = `/${T}/resetpassword/v1.0`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const ALL_TYPES = 'password oob redirect';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTINUE_BODY = JSON.stringify({
  data: {
    '@odata.type': 'microsoft.graph.OnOtpSendResponseData',
    actions: [{ '@odata.type': 'microsoft.graph.OtpSend.continueWithDefaultBehavior' }],
  },
});

// Native flows use the example directory (as the native sign-up and reset suites do).
const NATIVE_SPA = 'cccccccc-1111-0000-0000-000000000002';
const NATIVE_DAEMON = 'cccccccc-1111-0000-0000-000000000004';
const ADA = 'ada@example.dev';
const NEW_EMAIL = 'ann.lee@example.dev';
const OTP_USER = 'otp.user@example.dev';
// Hosted flows use the default seed.
const HOSTED_SPA = SEED.appSpaId;
const HOSTED_REDIRECT = SEED.spaRedirectUri;
const HOSTED_SCOPE = `openid profile offline_access api://${HOSTED_SPA}/${SEED.spaScopeValue}`;
const ALICE = 'alice@entralocal.dev';

const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

// ---- the receiver ------------------------------------------------------------------------------

interface Step {
  status?: number;
  contentType?: string;
  body?: string;
  /** Delay before answering, ms. */
  delayMs?: number;
}

interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: {
    type: string;
    source: string;
    data: {
      '@odata.type': string;
      otpContext: { identifier: string; onetimecode: string };
      tenantId: string;
      authenticationEventListenerId: string;
      customAuthenticationExtensionId: string;
      authenticationContext: {
        correlationId: string;
        client: { ip: string; locale: string; market: string };
        protocol: string;
        requestType: string;
        clientServicePrincipal: Record<string, string>;
        resourceServicePrincipal: Record<string, string>;
      };
    };
  };
}

class Receiver {
  readonly requests: Received[] = [];
  script: Step[] = [{}];
  private server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      this.requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Received['body'],
      });
      const step = this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
      setTimeout(() => {
        res.writeHead(step.status ?? 200, {
          'content-type': step.contentType ?? 'application/json',
        });
        res.end(step.body ?? CONTINUE_BODY);
      }, step.delayMs ?? 0);
    });
  });
  url = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/email/otp/callback?k=v`;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let receiver: Receiver;
let ctx: TestApp;

beforeEach(async () => {
  receiver = new Receiver();
  await receiver.start();
});
afterEach(async () => {
  await ctx?.close();
  await receiver.stop();
});

function callout(resource: string, timeoutMs = 2000): Partial<Config> {
  return { otpSendCallout: { url: receiver.url, resource, timeoutMs, maxRetries: 1 } };
}

// ---- helpers -----------------------------------------------------------------------------------

function directoryDoc(): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: { attributes: string[] }[];
  };
  doc.userFlows[0]!.attributes = [];
  return doc as unknown as Record<string, unknown>;
}

/** Native app: the example directory, password mode, sign-up, reset; callout on unless `over` says no. */
async function startNative(over: Partial<Config> = callout(NATIVE_DAEMON)): Promise<void> {
  ctx = await buildTestApp({
    nativeAuth: true,
    selfServiceSignUp: true,
    requirePassword: true,
    passwordReset: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(directoryDoc(), 'test-directory.json'),
    ...over,
  });
  ctx.app.store.users.create({
    tenantId: T,
    userPrincipalName: OTP_USER,
    mail: OTP_USER,
    displayName: 'Otp User',
    givenName: 'Otp',
    surname: 'User',
  });
}

/** Hosted app: the default seed with sign-up and reset on. */
async function startHosted(over: Partial<Config> = callout(`api://${SEED.appDaemonId}`)) {
  ctx = await buildTestApp({
    selfServiceSignUp: true,
    requirePassword: true,
    passwordReset: true,
    ...over,
  });
}

const post = (path: string, fields: Record<string, string>, headers = {}) =>
  ctx.inject({
    method: 'POST',
    url: path,
    headers: { ...FORM_HEADERS, ...headers },
    payload: new URLSearchParams(fields).toString(),
  });
type Res = Awaited<ReturnType<typeof post>>;
const tokenOf = (res: Res): string =>
  (res.json() as { continuation_token: string }).continuation_token;

const suStart = (username: string) =>
  post(`${SU}/start`, { client_id: NATIVE_SPA, username, challenge_type: ALL_TYPES });
const suChallenge = (token: string, headers = {}) =>
  post(
    `${SU}/challenge`,
    { client_id: NATIVE_SPA, continuation_token: token, challenge_type: ALL_TYPES },
    headers,
  );
const rpStart = (username: string) =>
  post(`${RP}/start`, { client_id: NATIVE_SPA, username, challenge_type: ALL_TYPES });
const rpChallenge = (token: string, headers = {}) =>
  post(
    `${RP}/challenge`,
    { client_id: NATIVE_SPA, continuation_token: token, challenge_type: ALL_TYPES },
    headers,
  );
const initiate = (username: string) =>
  post(INITIATE_PATH, { client_id: NATIVE_SPA, username, challenge_type: ALL_TYPES });
const signInChallenge = (token: string, headers = {}) =>
  post(
    CHALLENGE_PATH,
    { client_id: NATIVE_SPA, continuation_token: token, challenge_type: ALL_TYPES },
    headers,
  );

async function outbox(to: string): Promise<{ code: string; requestType: string }[]> {
  const res = await ctx.inject({
    method: 'GET',
    url: `/admin/api/outbox?to=${encodeURIComponent(to)}`,
  });
  return (res.json() as { value: { code: string; requestType: string }[] }).value;
}

async function jwks(): Promise<ReturnType<typeof createLocalJWKSet>> {
  const res = await ctx.inject({ method: 'GET', url: KEYS_PATH });
  return createLocalJWKSet(JSON.parse(res.body) as JSONWebKeySet);
}

// hosted page driving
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
async function hostedEmailStep(flow: 'signup' | 'reset', email: string, headers = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const query = new URLSearchParams({
    client_id: HOSTED_SPA,
    response_type: 'code',
    redirect_uri: HOSTED_REDIRECT,
    scope: HOSTED_SCOPE,
    state: 'st1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(flow === 'signup' ? { prompt: 'create' } : {}),
  });
  const page = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${query.toString()}`,
    headers,
  });
  expect(page.statusCode).toBe(200);
  return post(
    AUTHORIZE_PATH,
    {
      __el_state: inputValue(page.body, '__el_state'),
      __el_flow: flow,
      __el_ss_step: 'email',
      __el_ss_email: email,
    },
    headers,
  );
}

// ---- tests -------------------------------------------------------------------------------------

describe('native flows post the documented payload', () => {
  it('sign-up: one POST with the headers, payload and a verifiable token', async () => {
    await startNative();
    const started = await suStart(NEW_EMAIL);
    expect(started.statusCode).toBe(200);
    const res = await suChallenge(tokenOf(started), { 'client-request-id': randomUUID() });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { challenge_type: string }).challenge_type).toBe('oob');

    expect(receiver.requests).toHaveLength(1);
    const req = receiver.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/email/otp/callback?k=v');
    expect(req.headers['content-type']).toBe('application/json');
    const auth = req.headers.authorization ?? '';
    expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);

    const sent = (await outbox(NEW_EMAIL))[0]!;
    expect(sent.requestType).toBe('signUp');
    const d = req.body.data;
    expect(req.body.type).toBe('microsoft.graph.authenticationEvent.emailOtpSend');
    expect(req.body.source).toBe(`/tenants/${T}/applications/${NATIVE_SPA}`);
    expect(d['@odata.type']).toBe('microsoft.graph.onOtpSendCalloutData');
    expect(d.otpContext).toEqual({ identifier: NEW_EMAIL, onetimecode: sent.code });
    expect(d.tenantId).toBe(T);
    expect(d.authenticationEventListenerId).toMatch(GUID);
    expect(d.customAuthenticationExtensionId).toMatch(GUID);
    expect(d.authenticationContext).toMatchObject({
      protocol: 'OAUTH2.0',
      requestType: 'signUp',
      client: { ip: '127.0.0.1', locale: 'en-us', market: 'en-us' },
    });
    expect(d.authenticationContext.clientServicePrincipal).toMatchObject({
      id: servicePrincipalObjectId(T, NATIVE_SPA),
      appId: NATIVE_SPA,
    });

    const { payload, protectedHeader } = await jwtVerify(
      auth.slice('Bearer '.length),
      await jwks(),
      {
        issuer: ctx.config.issuer,
        audience: NATIVE_DAEMON,
      },
    );
    expect(protectedHeader.alg).toBe('RS256');
    expect(payload.azp).toBe(EVENTS_APP_ID);
    expect(payload.appid).toBe(EVENTS_APP_ID);
    expect(payload.ver).toBe('2.0');
    expect(payload.tid).toBe(T);
    expect(payload).not.toHaveProperty('roles');
  });

  it('uses an ISSUER override as iss and resolves an app id URI to the app GUID as aud', async () => {
    const issuer = `https://example-tenant.ciamlogin.test/${T}/v2.0`;
    ctx = await buildTestApp({
      nativeAuth: true,
      requirePassword: false,
      issuer,
      ...callout(`api://${SEED.appDaemonId}`),
    });
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: OTP_USER,
      mail: OTP_USER,
      displayName: 'Otp User',
    });
    const init = await post(INITIATE_PATH, {
      client_id: SEED.appSpaId,
      username: OTP_USER,
      challenge_type: ALL_TYPES,
    });
    const res = await post(CHALLENGE_PATH, {
      client_id: SEED.appSpaId,
      continuation_token: tokenOf(init),
      challenge_type: ALL_TYPES,
    });
    expect(res.statusCode).toBe(200);
    const auth = receiver.requests[0]!.headers.authorization ?? '';
    const { payload } = await jwtVerify(auth.slice('Bearer '.length), await jwks(), {
      issuer,
      audience: SEED.appDaemonId,
    });
    expect(payload.iss).toBe(issuer);
    expect(payload.aud).toBe(SEED.appDaemonId);
  });

  it('sign-in with an e-mail code sends requestType signIn', async () => {
    await startNative();
    const init = await initiate(OTP_USER);
    expect(init.statusCode).toBe(200);
    const res = await signInChallenge(tokenOf(init));
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]!.body.data.authenticationContext.requestType).toBe('signIn');
    expect(receiver.requests[0]!.body.data.otpContext.onetimecode).toBe(
      (await outbox(OTP_USER))[0]!.code,
    );
  });

  it('password reset sends requestType passwordReset', async () => {
    await startNative();
    const started = await rpStart(ADA);
    expect(started.statusCode).toBe(200);
    expect((await rpChallenge(tokenOf(started))).statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]!.body.data.authenticationContext.requestType).toBe('passwordReset');
    expect(receiver.requests[0]!.body.data.otpContext.identifier).toBe(ADA);
  });

  it('sends the first Accept-Language tag lower-cased, en-us without one, and a GUID correlation id', async () => {
    await startNative();
    const correlationId = randomUUID();
    const started = await suStart(NEW_EMAIL);
    await suChallenge(tokenOf(started), {
      'accept-language': 'en-GB,en;q=0.9',
      'client-request-id': correlationId,
    });
    const first = receiver.requests[0]!.body.data.authenticationContext;
    expect(first.client.locale).toBe('en-gb');
    expect(first.client.market).toBe('en-gb');
    expect(first.correlationId).toBe(correlationId);

    const again = await suChallenge(tokenOf(started));
    expect(again.statusCode).toBe(200);
    const second = receiver.requests[1]!.body.data.authenticationContext;
    expect(second.client.locale).toBe('en-us');
    expect(second.correlationId).toMatch(GUID);
    expect(second.correlationId).not.toBe(correlationId);
  });
});

describe('hosted flows post the payload', () => {
  it('sign-up sends signUp and the code on the page equals the payload code', async () => {
    await startHosted();
    const res = await hostedEmailStep('signup', 'nora.newuser@example.test', {
      'accept-language': 'fr-FR,fr;q=0.9',
    });
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    const d = receiver.requests[0]!.body.data;
    expect(d.authenticationContext.requestType).toBe('signUp');
    expect(d.authenticationContext.client.locale).toBe('fr-fr');
    expect(d.authenticationContext.correlationId).toMatch(GUID);
    expect(d.otpContext).toEqual({
      identifier: 'nora.newuser@example.test',
      onetimecode: simulatedCode(res.body),
    });
    const auth = receiver.requests[0]!.headers.authorization ?? '';
    const { payload } = await jwtVerify(auth.slice('Bearer '.length), await jwks(), {
      issuer: ctx.config.issuer,
      audience: SEED.appDaemonId,
    });
    expect(payload.azp).toBe(EVENTS_APP_ID);
  });

  it('password reset sends passwordReset', async () => {
    await startHosted();
    const res = await hostedEmailStep('reset', ALICE);
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]!.body.data.authenticationContext.requestType).toBe('passwordReset');
    expect(receiver.requests[0]!.body.data.otpContext.onetimecode).toBe(simulatedCode(res.body));
  });
});

describe('retries and failures', () => {
  it('retries once after a slow first answer and then succeeds', async () => {
    await startNative(callout(NATIVE_DAEMON, 200));
    receiver.script = [{ delayMs: 600 }, {}];
    const started = await suStart(NEW_EMAIL);
    const res = await suChallenge(tokenOf(started));
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(2);
    expect(await outbox(NEW_EMAIL)).toHaveLength(1);
  });

  it('answers native server_error 1100001 with the inner code after two 500s and issues no code', async () => {
    await startNative();
    receiver.script = [{ status: 500, body: 'boom' }];
    const started = await suStart(NEW_EMAIL);
    const res = await suChallenge(tokenOf(started));
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string; error_codes: number[]; error_description: string };
    expect(body.error).toBe('server_error');
    expect(body.error_codes).toEqual([1100001]);
    expect(body.error_description).toContain('AADSTS1100001');
    expect(body.error_description).toContain('1003002');
    expect(receiver.requests).toHaveLength(2);
    expect(await outbox(NEW_EMAIL)).toEqual([]);
  });

  it('does not retry a 401', async () => {
    await startNative();
    receiver.script = [{ status: 401, body: '{}' }];
    const started = await suStart(NEW_EMAIL);
    const res = await suChallenge(tokenOf(started));
    expect(res.statusCode).toBe(400);
    expect(receiver.requests).toHaveLength(1);
    expect(await outbox(NEW_EMAIL)).toEqual([]);
  });

  it('shows the hosted error page without a code when the receiver keeps failing', async () => {
    await startHosted();
    receiver.script = [{ status: 500 }];
    const res = await hostedEmailStep('signup', 'nora.newuser@example.test');
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('We could not send the verification code. Please try again.');
    expect(res.body).not.toContain('el-simulated-code');
    expect(await outbox('nora.newuser@example.test')).toEqual([]);
  });

  it('makes no request when the resource is not a registered application', async () => {
    await startNative(callout('api://not-registered'));
    const started = await suStart(NEW_EMAIL);
    const res = await suChallenge(tokenOf(started));
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error_description: string }).error_description).toContain('1003016');
    expect(receiver.requests).toHaveLength(0);
    expect(await outbox(NEW_EMAIL)).toEqual([]);
  });

  it('keeps the earlier code valid when a resend fails at the receiver', async () => {
    await startNative();
    const started = await suStart(NEW_EMAIL);
    const first = await suChallenge(tokenOf(started));
    expect(first.statusCode).toBe(200);
    const code = (await outbox(NEW_EMAIL))[0]!.code;
    receiver.script = [{ status: 500 }];
    const resend = await suChallenge(tokenOf(first));
    expect(resend.statusCode).toBe(400);
    const verify = await post(`${SU}/continue`, {
      client_id: NATIVE_SPA,
      continuation_token: tokenOf(first),
      grant_type: 'oob',
      oob: code,
    });
    // The earlier code is accepted: the flow moves on to the password step (password mode).
    expect((verify.json() as { error: string }).error).toBe('credential_required');
  });
});

describe('callout not configured', () => {
  it('sends nothing and behaves as before', async () => {
    await startNative({});
    const started = await suStart(NEW_EMAIL);
    const res = await suChallenge(tokenOf(started));
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(0);
    expect(await outbox(NEW_EMAIL)).toHaveLength(1);
  });
});
