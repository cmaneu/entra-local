import { createHash, randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/**
 * Integration tests for the simulated federated identity providers: sign-in page buttons,
 * `domain_hint`, the simulated provider page, just-in-time users, the `idp` claim on ID and access
 * tokens (and on refreshed tokens), local sign-in without `idp`, and the native-auth `redirect`.
 */

const T = TEST_TENANT_ID;
const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
const SPA = 'cccccccc-1111-0000-0000-000000000002';
const PLAIN = 'cccccccc-1111-0000-0000-000000000003';
const REDIRECT = 'http://localhost:5173';
const SCOPE = 'openid profile email offline_access';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const LOCAL = 'aaaaaaaa-1111-0000-0000-000000000001';

const directory = {
  version: 1,
  tenant: { id: T, domain: 'example.onmicrosoft.com' },
  identityProviders: [
    {
      id: 'google',
      type: 'google',
      profiles: [
        { sub: 'g-1', email: 'Ada@gmail.test', givenName: 'Ada', surname: 'Lovelace' },
        { sub: 'g-2', email: 'grace@gmail.test', name: 'Grace Hopper' },
      ],
    },
    { id: 'contoso', type: 'oidc', displayName: 'Contoso SSO', issuer: 'https://idp.contoso.test' },
  ],
  userFlows: [
    {
      id: 'signup-signin',
      displayName: 'Sign up and sign in',
      applications: [SPA],
      attributes: ['givenName', 'surname'],
      identityProviders: ['google', 'contoso'],
    },
  ],
  users: [
    {
      id: LOCAL,
      userPrincipalName: 'local@example.dev',
      displayName: 'Local User',
      mail: 'local@example.dev',
    },
  ],
  apps: [
    {
      appId: SPA,
      displayName: 'Example SPA',
      isConfidential: false,
      redirectUris: [{ uri: REDIRECT, type: 'spa' }],
    },
    {
      appId: PLAIN,
      displayName: 'Plain SPA',
      isConfidential: false,
      redirectUris: [{ uri: REDIRECT, type: 'spa' }],
    },
  ],
};

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

async function start(overrides: Partial<Config> = {}): Promise<void> {
  ctx = await buildTestApp({
    seedFile: 'test-directory.json',
    directory: parseDirectory(directory, 'test-directory.json'),
    ...overrides,
  });
}

interface Pkce {
  verifier: string;
  challenge: string;
}
function pkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorize(p: Pkce, extra: Record<string, string> = {}, client = SPA) {
  const qs = new URLSearchParams({
    client_id: client,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: SCOPE,
    state: 'st1',
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    ...extra,
  });
  return ctx.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${qs.toString()}` });
}

const unescape = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

function hrefOf(html: string, idpId: string): string {
  const m = new RegExp(`data-testid="el-idp-${idpId}" href="([^"]*)"`).exec(html);
  if (!m) throw new Error(`no button for ${idpId}`);
  return unescape(m[1]!);
}

function stateOf(html: string): string {
  const m = /name="__el_state" value="([^"]*)"/.exec(html);
  if (!m) throw new Error('no state field');
  return unescape(m[1]!);
}

function codeFrom(location: string | undefined): string {
  const url = new URL(location ?? '');
  const code = url.searchParams.get('code');
  if (!code) throw new Error(`no code in ${location}`);
  return code;
}

async function redeem(code: string, p: Pkce): Promise<Record<string, string>> {
  const res = await ctx.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM,
    payload: new URLSearchParams({
      client_id: SPA,
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: p.verifier,
    }).toString(),
  });
  expect(res.statusCode).toBe(200);
  return res.json() as Record<string, string>;
}

/** Drive picker → button → simulated page → POST, returning the redirect Location. */
async function federate(
  p: Pkce,
  idpId: string,
  fields: Record<string, string>,
): Promise<{ location: string | undefined; status: number }> {
  const page = await authorize(p);
  const get = await ctx.inject({ method: 'GET', url: hrefOf(page.body, idpId) });
  expect(get.statusCode).toBe(200);
  const res = await ctx.inject({
    method: 'POST',
    url: `/${T}/federation/${idpId}/simulate`,
    headers: FORM,
    payload: new URLSearchParams({ __el_state: stateOf(get.body), ...fields }).toString(),
  });
  return { location: res.headers.location as string | undefined, status: res.statusCode };
}

describe('sign-in page', () => {
  it('offers "Continue with" buttons for the providers of the flow', async () => {
    await start();
    const res = await authorize(pkce());
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Continue with Google');
    expect(res.body).toContain('Continue with Contoso SSO');
  });

  it('shows the buttons on the email-OTP entry page of an emailOtp flow', async () => {
    const d = structuredClone(directory) as typeof directory & {
      userFlows: Record<string, unknown>[];
    };
    d.userFlows[0]!.signInMethod = 'emailOtp';
    ctx = await buildTestApp({
      seedFile: 'test-directory.json',
      directory: parseDirectory(d, 'test-directory.json'),
    });
    const res = await authorize(pkce());
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('el-ss-email');
    expect(res.body).toContain('Continue with Google');
  });

  it('shows no buttons for an app that is in no flow', async () => {
    await start();
    const res = await authorize(pkce(), {}, PLAIN);
    expect(res.body).not.toContain('Continue with');
  });

  it('is unchanged without a directory file', async () => {
    ctx = await buildTestApp();
    const qs = new URLSearchParams({
      client_id: SEED.appSpaId,
      response_type: 'code',
      redirect_uri: SEED.spaRedirectUri,
      scope: 'openid',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    });
    const res = await ctx.inject({ method: 'GET', url: `${AUTHORIZE_PATH}?${qs.toString()}` });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('Continue with');
  });
});

describe('simulated provider', () => {
  it('is clearly labelled and lists the seeded profiles', async () => {
    await start();
    const page = await authorize(pkce());
    const get = await ctx.inject({ method: 'GET', url: hrefOf(page.body, 'google') });
    expect(get.body).toContain('Simulated Google');
    expect(get.body).toContain('no network call');
    expect(get.body).toContain('ada@gmail.test');
    expect(get.body).toContain('Grace Hopper');
  });

  it('rejects a tampered state and a provider the flow does not offer', async () => {
    await start();
    const bad = await ctx.inject({
      method: 'GET',
      url: `/${T}/federation/google/simulate?state=forged.sig`,
    });
    expect(bad.statusCode).toBe(400);
    const page = await authorize(pkce());
    const href = hrefOf(page.body, 'google').replace('/federation/google/', '/federation/nope/');
    const res = await ctx.inject({ method: 'GET', url: href });
    expect(res.statusCode).toBe(400);
  });
});

describe('federated sign-in', () => {
  it('issues tokens carrying the idp claim and provisions the user just in time', async () => {
    await start();
    const p = pkce();
    const { location, status } = await federate(p, 'google', { __el_profile: 'g-1' });
    expect(status).toBe(302);
    const tokens = await redeem(codeFrom(location), p);
    const id = decodeJwt(tokens.id_token!);
    const access = decodeJwt(tokens.access_token!);
    expect(id.idp).toBe('google.com');
    expect(access.idp).toBe('google.com');
    expect(id.email).toBe('ada@gmail.test');
    expect(id.name).toBe('Ada Lovelace');

    const user = ctx.app.store.users.getById(id.oid as string)!;
    expect(user.userPrincipalName).toBe('ada@gmail.test');
    expect(ctx.app.store.users.listIdentities(user.id)).toEqual([
      { signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'g-1' },
    ]);
  });

  it('keeps the same oid on repeat sign-in and carries idp through a refresh', async () => {
    await start();
    const p1 = pkce();
    const first = await redeem(
      codeFrom((await federate(p1, 'google', { __el_profile: 'g-1' })).location),
      p1,
    );
    const p2 = pkce();
    const second = await redeem(
      codeFrom((await federate(p2, 'google', { __el_profile: 'g-1' })).location),
      p2,
    );
    expect(decodeJwt(second.id_token!).oid).toBe(decodeJwt(first.id_token!).oid);

    const refreshed = await ctx.inject({
      method: 'POST',
      url: TOKEN_PATH,
      headers: FORM,
      payload: new URLSearchParams({
        client_id: SPA,
        grant_type: 'refresh_token',
        refresh_token: second.refresh_token!,
      }).toString(),
    });
    expect(refreshed.statusCode).toBe(200);
    const body = refreshed.json() as Record<string, string>;
    expect(decodeJwt(body.access_token!).idp).toBe('google.com');
    expect(decodeJwt(body.id_token!).idp).toBe('google.com');
  });

  it('accepts a typed email, with a stable subject, and a custom OIDC issuer idp', async () => {
    await start();
    const fields = { __el_fed_email: 'Zed@corp.test', __el_fed_name: 'Zed Zeta' };
    const p1 = pkce();
    const a = await redeem(codeFrom((await federate(p1, 'contoso', fields)).location), p1);
    const p2 = pkce();
    const b = await redeem(codeFrom((await federate(p2, 'contoso', fields)).location), p2);
    expect(decodeJwt(a.id_token!).idp).toBe('https://idp.contoso.test');
    expect(decodeJwt(b.id_token!).oid).toBe(decodeJwt(a.id_token!).oid);
    expect(decodeJwt(a.id_token!).name).toBe('Zed Zeta');
  });

  it('re-renders the provider page for an unknown profile or a missing email', async () => {
    await start();
    const p = pkce();
    const page = await authorize(p);
    const get = await ctx.inject({ method: 'GET', url: hrefOf(page.body, 'google') });
    const res = await ctx.inject({
      method: 'POST',
      url: `/${T}/federation/google/simulate`,
      headers: FORM,
      payload: new URLSearchParams({
        __el_state: stateOf(get.body),
        __el_fed_email: 'nope',
      }).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Enter an email address or pick a profile.');
  });

  it('does not add an idp claim for a local sign-in', async () => {
    await start();
    const p = pkce();
    const page = await authorize(p);
    const res = await ctx.inject({
      method: 'POST',
      url: AUTHORIZE_PATH,
      headers: FORM,
      payload: new URLSearchParams({ __el_state: stateOf(page.body), __el_user: LOCAL }).toString(),
    });
    expect(res.statusCode).toBe(302);
    const tokens = await redeem(codeFrom(res.headers.location as string), p);
    expect(decodeJwt(tokens.id_token!).idp).toBeUndefined();
    expect(decodeJwt(tokens.access_token!).idp).toBeUndefined();
  });
});

describe('domain_hint', () => {
  it('skips the picker for a matching provider', async () => {
    await start();
    const res = await authorize(pkce(), { domain_hint: 'google.com' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain(`/${T}/federation/google/simulate?state=`);
  });

  it('matches a custom OIDC issuer and ignores an unknown hint', async () => {
    await start();
    const custom = await authorize(pkce(), { domain_hint: 'https://idp.contoso.test' });
    expect(custom.headers.location).toContain('/federation/contoso/simulate');
    const unknown = await authorize(pkce(), { domain_hint: 'organizations' });
    expect(unknown.statusCode).toBe(200);
  });
});

describe('native authentication', () => {
  it('answers redirect for a federated-only account', async () => {
    await start({ nativeAuth: true });
    const p = pkce();
    await federate(p, 'google', { __el_profile: 'g-2' });
    const res = await ctx.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/initiate`,
      headers: FORM,
      payload: new URLSearchParams({
        client_id: SPA,
        username: 'grace@gmail.test',
        challenge_type: 'password oob redirect',
      }).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ challenge_type: 'redirect' });
  });
});
