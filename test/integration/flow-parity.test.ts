import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeJwt } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Flow parity: Entra External ID offers a browser-based flow (`/authorize` + hosted pages) and the
 * native authentication API. The same user, signed in through either, must get the same token
 * claims (ID and access token), apart from the values that differ per issuance. One app sits in a
 * user flow with an extension-attribute optional claim, the token-issuance callout and MFA; a
 * second app is in an `emailOtp` flow.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const INITIATE_PATH = `/${T}/oauth2/v2.0/initiate`;
const CHALLENGE_PATH = `/${T}/oauth2/v2.0/challenge`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

// Ids from entra-local.directory.example.json.
const API = 'cccccccc-1111-0000-0000-000000000001';
const MFA_SPA = 'cccccccc-1111-0000-0000-000000000002'; // in the flow with MFA
const SPA_REDIRECT = 'http://localhost:5173';
const OTP_APP = 'cccccccc-1111-0000-0000-000000000003'; // moved into an emailOtp flow below
const OTP_REDIRECT = 'myapp://auth';
const RECEIVER_APP = 'cccccccc-1111-0000-0000-000000000004'; // stands in for the callout's resource
const USER = 'ada@example.dev';
const PASSWORD = 'Password1!';
const EXT_COMPANY = 'extension_dddddddd111100000000000000000001_Company';
const EXT_POINTS = 'extension_dddddddd111100000000000000000001_LoyaltyPoints';
const SCOPE = 'openid profile offline_access api://example-api/access_as_user';
const TYPES = 'password oob redirect';
const EXAMPLE_PATH = fileURLToPath(
  new URL('../../entra-local.directory.example.json', import.meta.url),
);

/** Claims that differ on every issuance (`auth_time` is compared by presence only). */
const VOLATILE = ['iat', 'nbf', 'exp', 'uti', 'aio', 'nonce', 'rh', 'sid', 'auth_time'];

type Claims = Record<string, unknown>;

function directoryDoc(): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as {
    userFlows: Record<string, unknown>[];
    apps: { appId: string; optionalClaims?: unknown }[];
  };
  const claims = [{ name: EXT_COMPANY }, { name: EXT_POINTS }];
  // The ID token claims come from the client app, the access token claims from the API.
  for (const appId of [MFA_SPA, OTP_APP]) {
    doc.apps.find((a) => a.appId === appId)!.optionalClaims = { idToken: claims, accessToken: [] };
  }
  const api = doc.apps.find((a) => a.appId === API)!;
  api.optionalClaims = { idToken: [], accessToken: [...claims, { name: 'email' }] };
  doc.userFlows[0]!.mfa = { required: true };
  doc.userFlows.push({
    id: 'otp',
    displayName: 'Email one-time passcode',
    applications: [OTP_APP],
    signInMethod: 'emailOtp',
    attributes: ['givenName', 'surname'],
  });
  return doc as unknown as Record<string, unknown>;
}

// ---- the callout receiver ------------------------------------------------------------------------

let receiver: Server;
let receiverUrl = '';
let ctx: TestApp;

beforeEach(async () => {
  receiver = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            '@odata.type': 'microsoft.graph.onTokenIssuanceStartResponseData',
            actions: [
              {
                '@odata.type': 'microsoft.graph.tokenIssuanceStart.provideClaimsForToken',
                claims: { DateOfBirth: '01/01/2000', CustomRoles: ['Writer', 'Editor'] },
              },
            ],
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/claims`;
  ctx = await buildTestApp({
    nativeAuth: true,
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(directoryDoc(), 'test-directory.json'),
    tokenIssuanceCallout: {
      url: receiverUrl,
      resource: RECEIVER_APP,
      timeoutMs: 2000,
      maxRetries: 0,
      appIds: [],
    },
  });
});
afterEach(async () => {
  await ctx?.close();
  receiver.closeAllConnections();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

// ---- helpers -------------------------------------------------------------------------------------

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();
const post = (path: string, fields: Record<string, string>) =>
  ctx.inject({ method: 'POST', url: path, headers: FORM_HEADERS, payload: form(fields) });

function inputValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`input ${name} not found`);
  return m[1]!
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const lastCode = (): string => ctx.app.codeDelivery.outbox({ to: USER })[0]!.code;

interface Issued {
  id: Claims;
  access: Claims;
}

function decodeBoth(body: { id_token?: string; access_token?: string }): Issued {
  expect(body.id_token).toBeTruthy();
  expect(body.access_token).toBeTruthy();
  return { id: decodeJwt(body.id_token!), access: decodeJwt(body.access_token!) };
}

/** Start a hosted sign-in; returns the signed state and the PKCE verifier. */
async function authorize(clientId: string, redirect: string) {
  const verifier = randomBytes(32).toString('base64url');
  const res = await ctx.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: SCOPE,
      code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return { state: inputValue(res.body, '__el_state'), verifier, page: res.body };
}

/** Redeem the auth code of a redirect `location` at `/token`. */
async function redeem(
  location: string,
  clientId: string,
  redirect: string,
  verifier: string,
): Promise<Issued> {
  const res = await post(TOKEN_PATH, {
    grant_type: 'authorization_code',
    client_id: clientId,
    code: new URL(location).searchParams.get('code')!,
    redirect_uri: redirect,
    code_verifier: verifier,
  });
  expect(res.statusCode, res.body).toBe(200);
  return decodeBoth(res.json() as { id_token: string; access_token: string });
}

/** Browser flow, password then the hosted MFA e-mail code. */
async function hostedPasswordMfa(): Promise<Issued> {
  const { state, verifier } = await authorize(MFA_SPA, SPA_REDIRECT);
  const challenge = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_username: USER,
    __el_password: PASSWORD,
  });
  expect(challenge.statusCode, challenge.body).toBe(200);
  const verified = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_mfa: inputValue(challenge.body, '__el_mfa'),
    __el_mfa_step: 'verify',
    __el_mfa_code: lastCode(),
  });
  expect(verified.statusCode, verified.body).toBe(302);
  return redeem(String(verified.headers.location), MFA_SPA, SPA_REDIRECT, verifier);
}

/** Native flow, password then the `mfa_oob` code. */
async function nativePasswordMfa(): Promise<Issued> {
  const init = await post(INITIATE_PATH, {
    client_id: MFA_SPA,
    username: USER,
    challenge_type: TYPES,
    capabilities: 'mfa_required',
  });
  expect(init.statusCode, init.body).toBe(200);
  const chal = await post(CHALLENGE_PATH, {
    client_id: MFA_SPA,
    continuation_token: (init.json() as { continuation_token: string }).continuation_token,
    challenge_type: TYPES,
  });
  const needMfa = await post(TOKEN_PATH, {
    client_id: MFA_SPA,
    continuation_token: (chal.json() as { continuation_token: string }).continuation_token,
    grant_type: 'password',
    password: PASSWORD,
    scope: SCOPE,
  });
  expect(needMfa.json()).toMatchObject({ suberror: 'mfa_required' });
  const mfaChal = await post(CHALLENGE_PATH, {
    client_id: MFA_SPA,
    continuation_token: (needMfa.json() as { continuation_token: string }).continuation_token,
  });
  const tokens = await post(TOKEN_PATH, {
    client_id: MFA_SPA,
    continuation_token: (mfaChal.json() as { continuation_token: string }).continuation_token,
    grant_type: 'mfa_oob',
    oob: lastCode(),
    scope: SCOPE,
  });
  expect(tokens.statusCode, tokens.body).toBe(200);
  return decodeBoth(tokens.json() as { id_token: string; access_token: string });
}

/** Browser flow of the emailOtp app: e-mail, then the e-mail code. */
async function hostedEmailOtp(): Promise<Issued> {
  const { state, verifier } = await authorize(OTP_APP, OTP_REDIRECT);
  const codePage = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_flow: 'otp',
    __el_ss_step: 'email',
    __el_ss_email: USER,
  });
  expect(codePage.statusCode, codePage.body).toBe(200);
  const done = await post(AUTHORIZE_PATH, {
    __el_state: state,
    __el_flow: 'otp',
    __el_ss: inputValue(codePage.body, '__el_ss'),
    __el_ss_step: 'code',
    __el_code: lastCode(),
  });
  expect(done.statusCode, done.body).toBe(302);
  return redeem(String(done.headers.location), OTP_APP, OTP_REDIRECT, verifier);
}

/** Native flow of the emailOtp app: the `oob` grant. */
async function nativeEmailOtp(): Promise<Issued> {
  const init = await post(INITIATE_PATH, {
    client_id: OTP_APP,
    username: USER,
    challenge_type: TYPES,
  });
  expect(init.statusCode, init.body).toBe(200);
  const chal = await post(CHALLENGE_PATH, {
    client_id: OTP_APP,
    continuation_token: (init.json() as { continuation_token: string }).continuation_token,
    challenge_type: TYPES,
  });
  expect(chal.json()).toMatchObject({ challenge_type: 'oob' });
  const tokens = await post(TOKEN_PATH, {
    client_id: OTP_APP,
    continuation_token: (chal.json() as { continuation_token: string }).continuation_token,
    grant_type: 'oob',
    oob: lastCode(),
    scope: SCOPE,
  });
  expect(tokens.statusCode, tokens.body).toBe(200);
  return decodeBoth(tokens.json() as { id_token: string; access_token: string });
}

/** `claims` without the per-issuance values; `auth_time` is reduced to whether it is present. */
function stable(claims: Claims): Claims {
  const copy: Claims = { ...claims, auth_time: 'auth_time' in claims };
  for (const name of VOLATILE) if (name !== 'auth_time') delete copy[name];
  return copy;
}

function expectSameClaims(hosted: Issued, native: Issued): void {
  expect(stable(native.id)).toEqual(stable(hosted.id));
  expect(stable(native.access)).toEqual(stable(hosted.access));
}

// ---- tests ---------------------------------------------------------------------------------------

describe('browser and native flows issue the same claims', () => {
  it('password then MFA: extension optional claims, the callout claims and amr match', async () => {
    const hosted = await hostedPasswordMfa();
    const native = await nativePasswordMfa();

    // The configured features are really in play (a parity of two empty claim sets proves nothing).
    for (const claims of [hosted.id, native.id]) {
      expect(claims[EXT_COMPANY]).toBe('Analytical Engines');
      expect(claims[EXT_POINTS]).toBe(42);
      expect(claims.DateOfBirth).toBe('01/01/2000');
      expect(claims.amr).toEqual(['pwd', 'mfa']);
    }
    for (const claims of [hosted.access, native.access]) {
      expect(claims[EXT_COMPANY]).toBe('Analytical Engines');
      expect(claims.DateOfBirth).toBe('01/01/2000');
      expect(claims.amr).toEqual(['pwd', 'mfa']);
    }
    expectSameClaims(hosted, native);
  });

  it('e-mail one-time passcode: extension optional claims and the callout claims match', async () => {
    const hosted = await hostedEmailOtp();
    const native = await nativeEmailOtp();

    for (const claims of [hosted.id, native.id, hosted.access, native.access]) {
      expect(claims[EXT_COMPANY]).toBe('Analytical Engines');
      expect(claims.DateOfBirth).toBe('01/01/2000');
    }
    expectSameClaims(hosted, native);
  });
});
