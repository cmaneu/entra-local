import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';
import { MFA_APP, MFA_PASSWORD, MFA_USER, mfaDirectory } from '../helpers/mfaDirectory.js';

/**
 * Integration tests for the OnTokenIssuanceStart callout: a real `node:http` receiver on 127.0.0.1
 * scripted per test, the app driven in-process through the authorization code, device code and
 * native authentication grants (which call it), refresh and client credentials (which do not).
 */

const T = TEST_TENANT_ID;
const EVENTS_APP_ID = '99045fe1-7639-4a75-9d4a-577b6ca3810f';
const KEYS_PATH = `/${T}/discovery/v2.0/keys`;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const DEVICECODE_PATH = `/${T}/oauth2/v2.0/devicecode`;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };
const SPA = SEED.appSpaId;
const REDIRECT = SEED.spaRedirectUri;
const SCOPE = `openid profile offline_access api://${SPA}/${SEED.spaScopeValue}`;
const RECEIVER_APP = SEED.appDaemonId;
const PROVIDE = 'microsoft.graph.tokenIssuanceStart.provideClaimsForToken';

const answer = (claims: Record<string, unknown>): string =>
  JSON.stringify({
    data: {
      '@odata.type': 'microsoft.graph.onTokenIssuanceStartResponseData',
      actions: [{ '@odata.type': PROVIDE, claims }],
    },
  });
const CLAIMS = { DateOfBirth: '01/01/2000', CustomRoles: ['Writer', 'Editor'] };

// ---- the receiver ------------------------------------------------------------------------------

interface Step {
  status?: number;
  body?: string;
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
      tenantId: string;
      authenticationContext: {
        correlationId: string;
        client: { ip: string; locale: string; market: string };
        protocol: string;
        clientServicePrincipal: Record<string, string>;
        resourceServicePrincipal: Record<string, string>;
        user: Record<string, string>;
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
      res.writeHead(step.status ?? 200, { 'content-type': 'application/json' });
      res.end(step.body ?? answer(CLAIMS));
    });
  });
  url = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/claims?k=v`;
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

function callout(over: Partial<NonNullable<Config['tokenIssuanceCallout']>> = {}): Partial<Config> {
  return {
    tokenIssuanceCallout: {
      url: receiver.url,
      resource: `api://${RECEIVER_APP}`,
      timeoutMs: 2000,
      maxRetries: 1,
      appIds: [],
      ...over,
    },
  };
}

// ---- helpers -----------------------------------------------------------------------------------

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const post = (path: string, fields: Record<string, string>) =>
  ctx.inject({ method: 'POST', url: path, headers: FORM_HEADERS, payload: form(fields) });

const s256 = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

function extractSignedState(html: string): string {
  const m = /name="__el_state" value="([^"]*)"/.exec(html);
  if (!m) throw new Error('signed state not found');
  return m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

interface TokenBody {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
  error_codes?: number[];
}

/** Sign Alice in interactively (PKCE) and redeem the code at the token endpoint. */
async function authCodeGrant(scope: string = SCOPE): Promise<Awaited<ReturnType<typeof post>>> {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: SPA,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope,
    nonce: 'n-1',
    code_challenge: s256(verifier),
    code_challenge_method: 'S256',
  });
  const page = await ctx.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${params.toString()}` });
  expect(page.statusCode).toBe(200);
  const submit = await ctx.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: form({ __el_state: extractSignedState(page.body), __el_user: SEED.userAliceId }),
  });
  expect(submit.statusCode).toBe(302);
  const code = new URL(submit.headers.location as string).searchParams.get('code')!;
  return post(TOKEN_PATH, {
    grant_type: 'authorization_code',
    client_id: SPA,
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
  });
}

async function jwks(): Promise<ReturnType<typeof createLocalJWKSet>> {
  const res = await ctx.inject({ method: 'GET', url: KEYS_PATH });
  return createLocalJWKSet(JSON.parse(res.body) as JSONWebKeySet);
}

// ---- tests -------------------------------------------------------------------------------------

describe('authorization code grant', () => {
  it('posts the documented payload and adds the claims to the ID and access tokens', async () => {
    ctx = await buildTestApp(callout());
    const res = await authCodeGrant();
    expect(res.statusCode).toBe(200);
    const body = res.json() as TokenBody;

    for (const token of [body.id_token!, body.access_token]) {
      const { payload } = await jwtVerify(token, await jwks());
      expect(payload.DateOfBirth).toBe('01/01/2000');
      expect(payload.CustomRoles).toEqual(['Writer', 'Editor']);
      expect(payload.sub).toBeTruthy();
    }

    expect(receiver.requests).toHaveLength(1);
    const req = receiver.requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/claims?k=v');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.body.type).toBe('microsoft.graph.authenticationEvent.tokenIssuanceStart');
    expect(req.body.source).toBe(`/tenants/${T}/applications/${SPA}`);
    expect(req.body.data['@odata.type']).toBe('microsoft.graph.onTokenIssuanceStartCalloutData');
    expect(req.body.data.tenantId).toBe(T);
    const actx = req.body.data.authenticationContext;
    expect(actx.protocol).toBe('OAUTH2.0');
    expect(actx.clientServicePrincipal.appId).toBe(SPA);
    expect(actx.resourceServicePrincipal.appId).toBe(SPA);
    expect(actx.user.id).toBe(SEED.userAliceId);
    expect(actx.user.userPrincipalName).toBe('alice@entralocal.dev');

    // The bearer token is the authentication-events service's token for the receiver app.
    const auth = req.headers.authorization ?? '';
    expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const { payload } = await jwtVerify(auth.slice('Bearer '.length), await jwks());
    expect(payload.aud).toBe(RECEIVER_APP);
    expect(payload.azp).toBe(EVENTS_APP_ID);
    expect(payload.appid).toBe(EVENTS_APP_ID);
    expect(payload.ver).toBe('2.0');
    expect(typeof payload.exp).toBe('number');
    // What Microsoft's AuthenticationEvents library checks when pointed at the emulator's metadata
    // (AuthorityUrl = <origin>/<tenant>): the issuer of the v2.0 discovery document, the keys at its
    // jwks_uri, `aud` = the receiver app id, `azp` = the events app id, a `ver` claim.
    const discovery = await ctx.inject({
      method: 'GET',
      url: `/${T}/v2.0/.well-known/openid-configuration`,
    });
    expect(payload.iss).toBe((discovery.json() as { issuer: string }).issuer);
  });

  it('describes an OIDC-only (Graph audience) token request with the Graph appId', async () => {
    ctx = await buildTestApp(callout());
    const res = await authCodeGrant('openid profile');
    expect(res.statusCode, res.body).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    const sent = receiver.requests[0]!.body;
    const graph = '00000003-0000-0000-c000-000000000000';
    expect(sent.source).toBe(`/tenants/${T}/applications/${graph}`);
    expect(sent.data.authenticationContext.resourceServicePrincipal).toMatchObject({
      appId: graph,
      displayName: 'Microsoft Graph',
    });
  });

  it('never overwrites a protected claim', async () => {
    receiver.script = [
      { body: answer({ sub: 'evil', roles: ['admin'], scp: 'everything', extra: 'ok' }) },
    ];
    ctx = await buildTestApp(callout());
    const body = (await authCodeGrant()).json() as TokenBody;
    const access = decodeJwt(body.access_token);
    expect(access.extra).toBe('ok');
    expect(access.sub).not.toBe('evil');
    expect(access.roles).toBeUndefined();
    expect(access.scp).toBe(`openid profile ${SEED.spaScopeValue}`);
    expect(decodeJwt(body.id_token!).sub).not.toBe('evil');
  });

  it('makes no call when the feature is off', async () => {
    ctx = await buildTestApp();
    const body = (await authCodeGrant()).json() as TokenBody;
    expect(receiver.requests).toHaveLength(0);
    expect(decodeJwt(body.access_token).DateOfBirth).toBeUndefined();
    expect(decodeJwt(body.id_token!).DateOfBirth).toBeUndefined();
  });

  it('skips apps that are not listed in appIds', async () => {
    ctx = await buildTestApp(callout({ appIds: [SEED.appSpaFrontId] }));
    const body = (await authCodeGrant()).json() as TokenBody;
    expect(receiver.requests).toHaveLength(0);
    expect(decodeJwt(body.access_token).DateOfBirth).toBeUndefined();
  });

  it('calls for a listed app (case-insensitive)', async () => {
    ctx = await buildTestApp(callout({ appIds: [SPA.toUpperCase()] }));
    const body = (await authCodeGrant()).json() as TokenBody;
    expect(receiver.requests).toHaveLength(1);
    expect(decodeJwt(body.access_token).DateOfBirth).toBe('01/01/2000');
  });

  it('fails the token request when the receiver fails, after one retry', async () => {
    receiver.script = [{ status: 500, body: 'boom' }];
    ctx = await buildTestApp(callout());
    const res = await authCodeGrant();
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json() as TokenBody;
    expect(body.access_token).toBeUndefined();
    expect(body.error).toBe('server_error');
    expect(body.error_codes).toEqual([1100001]);
    expect(body.error_description).toContain(
      'AADSTS1100001: Non-retryable error has occurred. Custom extension error 1003002.',
    );
    expect(receiver.requests).toHaveLength(2);
  });

  it('fails the token request for a malformed answer, without a retry', async () => {
    receiver.script = [{ body: JSON.stringify({ data: { actions: [] } }) }];
    ctx = await buildTestApp(callout());
    const body = (await authCodeGrant()).json() as TokenBody;
    expect(body.error).toBe('server_error');
    expect(body.error_description).toContain('Custom extension error 1003010.');
    expect(receiver.requests).toHaveLength(1);
  });
});

describe('grants that do not call the receiver', () => {
  it('refresh_token does not call it (the claims are not re-added)', async () => {
    ctx = await buildTestApp(callout());
    const first = (await authCodeGrant()).json() as TokenBody;
    expect(receiver.requests).toHaveLength(1);

    const refreshed = await post(TOKEN_PATH, {
      grant_type: 'refresh_token',
      client_id: SPA,
      refresh_token: first.refresh_token!,
      scope: SCOPE,
    });
    expect(refreshed.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(1);
    const body = refreshed.json() as TokenBody;
    expect(decodeJwt(body.access_token).DateOfBirth).toBeUndefined();
  });

  it('client_credentials does not call it', async () => {
    ctx = await buildTestApp(callout());
    const res = await post(TOKEN_PATH, {
      grant_type: 'client_credentials',
      client_id: SEED.appDaemonId,
      client_secret: SEED.daemonSecret,
      scope: `api://${SEED.appDaemonId}/.default`,
    });
    expect(res.statusCode).toBe(200);
    expect(receiver.requests).toHaveLength(0);
    expect(decodeJwt((res.json() as TokenBody).access_token).DateOfBirth).toBeUndefined();
  });
});

describe('device code grant', () => {
  it('calls the receiver and adds the claims', async () => {
    ctx = await buildTestApp(callout());
    const da = (await post(DEVICECODE_PATH, { client_id: SPA, scope: SCOPE })).json() as {
      device_code: string;
      user_code: string;
    };
    ctx.app.store.deviceCodes.approve(da.user_code, SEED.userAliceId);
    const res = await post(TOKEN_PATH, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: SPA,
      device_code: da.device_code,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as TokenBody;
    expect(receiver.requests).toHaveLength(1);
    expect(decodeJwt(body.access_token).DateOfBirth).toBe('01/01/2000');
    expect(decodeJwt(body.id_token!).CustomRoles).toEqual(['Writer', 'Editor']);
  });

  it('fails the poll when the receiver fails', async () => {
    receiver.script = [{ status: 400, body: '{}' }];
    ctx = await buildTestApp(callout());
    const da = (await post(DEVICECODE_PATH, { client_id: SPA, scope: SCOPE })).json() as {
      device_code: string;
      user_code: string;
    };
    ctx.app.store.deviceCodes.approve(da.user_code, SEED.userAliceId);
    const res = await post(TOKEN_PATH, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: SPA,
      device_code: da.device_code,
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as TokenBody).error).toBe('server_error');
  });
});

describe('native authentication', () => {
  it('calls the receiver on the password grant and adds the claims', async () => {
    ctx = await buildTestApp({ nativeAuth: true, ...callout() });
    const init = await post(INITIATE_PATH, {
      client_id: SPA,
      username: 'alice@entralocal.dev',
      challenge_type: 'password oob redirect',
    });
    const chal = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
      challenge_type: 'password oob redirect',
    });
    const res = await post(TOKEN_PATH, {
      client_id: SPA,
      continuation_token: (chal.json() as { continuation_token: string }).continuation_token,
      grant_type: 'password',
      password: SEED.userPassword,
      scope: SCOPE,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as TokenBody;
    expect(receiver.requests).toHaveLength(1);
    expect(decodeJwt(body.access_token).DateOfBirth).toBe('01/01/2000');
    expect(decodeJwt(body.id_token!).DateOfBirth).toBe('01/01/2000');
  });
});

describe('native authentication: the other grants call the receiver too', () => {
  const TYPES = 'password oob redirect';

  /** Assert one callout request and the added claims on both tokens of a token response. */
  function expectClaimsAdded(res: Awaited<ReturnType<typeof post>>): void {
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as TokenBody;
    expect(receiver.requests).toHaveLength(1);
    expect(decodeJwt(body.access_token).DateOfBirth).toBe('01/01/2000');
    expect(decodeJwt(body.id_token!).DateOfBirth).toBe('01/01/2000');
  }

  it('oob grant: calls it and adds the claims', async () => {
    ctx = await buildTestApp({ nativeAuth: true, ...callout() });
    // A user with no password gets the e-mail code at sign-in.
    const upn = 'otp.user@entralocal.dev';
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: upn,
      mail: upn,
      displayName: 'Otp User',
      accountEnabled: true,
    });
    const init = await post(INITIATE_PATH, {
      client_id: SPA,
      username: upn,
      challenge_type: TYPES,
    });
    const chal = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
      challenge_type: TYPES,
    });
    expect(chal.json()).toMatchObject({ challenge_type: 'oob' });
    const res = await post(TOKEN_PATH, {
      client_id: SPA,
      continuation_token: (chal.json() as { continuation_token: string }).continuation_token,
      grant_type: 'oob',
      oob: ctx.app.codeDelivery.outbox({ to: upn })[0]!.code,
      scope: SCOPE,
    });
    expectClaimsAdded(res);
  });

  it('oob grant: a failing receiver spends the code; a resend issues a fresh one that succeeds', async () => {
    // Two failures (the request and its one retry), then the receiver recovers.
    receiver.script = [{ status: 500, body: 'boom' }, { status: 500, body: 'boom' }, {}];
    ctx = await buildTestApp({ nativeAuth: true, ...callout() });
    const upn = 'otp.retry@entralocal.dev';
    ctx.app.store.users.create({
      tenantId: T,
      userPrincipalName: upn,
      mail: upn,
      displayName: 'Otp Retry',
      accountEnabled: true,
    });
    const init = await post(INITIATE_PATH, {
      client_id: SPA,
      username: upn,
      challenge_type: TYPES,
    });
    const initToken = (init.json() as { continuation_token: string }).continuation_token;
    const chal = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: initToken,
      challenge_type: TYPES,
    });
    const token = (chal.json() as { continuation_token: string }).continuation_token;
    const grant = (code: string) =>
      post(TOKEN_PATH, {
        client_id: SPA,
        continuation_token: token,
        grant_type: 'oob',
        oob: code,
        scope: SCOPE,
      });
    const first = ctx.app.codeDelivery.outbox({ to: upn })[0]!.code;

    const failed = await grant(first);
    expect(failed.statusCode).toBe(400);
    expect(failed.json()).toMatchObject({ error: 'server_error' });
    expect(receiver.requests).toHaveLength(2);

    // The code was consumed before the callout, so the same token + code is refused ...
    const retry = await grant(first);
    expect(retry.statusCode).toBe(400);
    expect(retry.json()).toMatchObject({ error: 'invalid_grant', suberror: 'invalid_oob_value' });
    expect(receiver.requests).toHaveLength(2);

    // ... until a resend issues a fresh code, which now gets through.
    const resend = await post(CHALLENGE_PATH, {
      client_id: SPA,
      continuation_token: initToken,
      challenge_type: TYPES,
    });
    expect(resend.statusCode).toBe(200);
    const sent = ctx.app.codeDelivery.outbox({ to: upn });
    expect(sent).toHaveLength(2);
    const fresh = sent[0]!.code; // the outbox lists the newest first
    const ok = await post(TOKEN_PATH, {
      client_id: SPA,
      continuation_token: (resend.json() as { continuation_token: string }).continuation_token,
      grant_type: 'oob',
      oob: fresh,
      scope: SCOPE,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(decodeJwt((ok.json() as TokenBody).access_token).DateOfBirth).toBe('01/01/2000');
  });

  it('mfa_oob grant: calls it and adds the claims', async () => {
    ctx = await buildTestApp({
      nativeAuth: true,
      seedFile: 'test-directory.json',
      directory: mfaDirectory(),
      // The example directory's daemon app stands in for the receiver's resource.
      ...callout({ resource: 'cccccccc-1111-0000-0000-000000000004' }),
    });
    const init = await post(INITIATE_PATH, {
      client_id: MFA_APP,
      username: MFA_USER,
      challenge_type: TYPES,
      capabilities: 'mfa_required',
    });
    const chal = await post(CHALLENGE_PATH, {
      client_id: MFA_APP,
      continuation_token: (init.json() as { continuation_token: string }).continuation_token,
    });
    const mfa = await post(TOKEN_PATH, {
      client_id: MFA_APP,
      continuation_token: (chal.json() as { continuation_token: string }).continuation_token,
      grant_type: 'password',
      password: MFA_PASSWORD,
      scope: 'openid profile',
    });
    // MFA is outstanding: the password grant answers mfa_required and calls nothing yet.
    expect(mfa.json()).toMatchObject({ suberror: 'mfa_required' });
    expect(receiver.requests).toHaveLength(0);
    const mfaChal = await post(CHALLENGE_PATH, {
      client_id: MFA_APP,
      continuation_token: (mfa.json() as { continuation_token: string }).continuation_token,
    });
    const res = await post(TOKEN_PATH, {
      client_id: MFA_APP,
      continuation_token: (mfaChal.json() as { continuation_token: string }).continuation_token,
      grant_type: 'mfa_oob',
      oob: ctx.app.codeDelivery.outbox({ to: MFA_USER })[0]!.code,
      scope: 'openid profile',
    });
    expectClaimsAdded(res);
  });

  it('continuation_token grant (after sign-up): calls it and adds the claims', async () => {
    ctx = await buildTestApp({ nativeAuth: true, selfServiceSignUp: true, ...callout() });
    const email = 'new.user@entralocal.dev';
    const SU = `/${T}/signup/v1.0`;
    const next = async (path: string, fields: Record<string, string>): Promise<string> => {
      const res = await post(`${SU}/${path}`, { client_id: SPA, ...fields });
      const token = (res.json() as { continuation_token?: string }).continuation_token;
      if (!token) throw new Error(`sign-up ${path} gave no token: ${res.body}`);
      return token;
    };
    const started = await next('start', { username: email, challenge_type: TYPES });
    const challenged = await next('challenge', {
      continuation_token: started,
      challenge_type: TYPES,
    });
    const attributes = JSON.stringify({ givenName: 'New', surname: 'User' });
    const oob = await post(`${SU}/continue`, {
      client_id: SPA,
      continuation_token: challenged,
      grant_type: 'oob',
      oob: ctx.app.codeDelivery.outbox({ to: email })[0]!.code,
    });
    // The default flow still needs the name: the error carries the token to continue with.
    const done = await next('continue', {
      continuation_token: (oob.json() as { continuation_token: string }).continuation_token,
      grant_type: 'attributes',
      attributes,
    });
    const res = await post(TOKEN_PATH, {
      client_id: SPA,
      continuation_token: done,
      grant_type: 'continuation_token',
      scope: SCOPE,
    });
    expectClaimsAdded(res);
  });
});
