import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { buildApp } from '../../src/app.js';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { buildDelegatedAccessClaims } from '../../src/tokens/claims.js';
import { TEST_TENANT_ID, TMP_DIR, makeTestConfig } from './constants.js';
import { testSigningKey } from './signingKeyFixture.js';

/**
 * Shared fixtures of the Graph user-writes suites: a directory shaped like a typical consumer of
 * the Graph SDK (a tenant domain, declared custom attributes, a confidential app with a secret and
 * a public SPA), tokens minted for it and small request helpers.
 */

export const T = TEST_TENANT_ID;
export const DOMAIN = 'contoso.example';
export const EXTENSION_APP_ID = 'abcdef01-2345-6789-abcd-ef0123456789';
const EXT_PREFIX = `extension_${EXTENSION_APP_ID.replaceAll('-', '')}_`;
export const EXT_LOGIN = `${EXT_PREFIX}Login`;
export const EXT_AGE = `${EXT_PREFIX}AgeConfirmation15`;
export const EXT_TERMS = `${EXT_PREFIX}TermsAndPrivacyConsent`;
export const EXT_VISITS = `${EXT_PREFIX}VisitCount`;

export const WRITER_APP_ID = 'cccccccc-2222-0000-0000-000000000001';
export const WRITER_SECRET = 'writer-dev-secret-not-for-production';
export const SPA_APP_ID = 'cccccccc-2222-0000-0000-000000000002';
export const SPA_REDIRECT = 'http://localhost:5173';
export const SEED_USER_ID = 'aaaaaaaa-2222-0000-0000-000000000001';
export const SEED_USER_UPN = 'seed.user@example.dev';
export const SEED_USER_PASSWORD = 'Password1!';

export const TOKEN_PATH = `/${T}/oauth2/v2.0/token`;
export const AUTHORIZE_PATH = `/${T}/oauth2/v2.0/authorize`;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' };

export function directoryDoc(): Record<string, unknown> {
  return {
    version: 1,
    includeBuiltInSeed: false,
    tenant: { id: T, displayName: 'Contoso Example', domain: DOMAIN },
    extensionAppId: EXTENSION_APP_ID,
    customAttributes: [
      { name: 'Login', dataType: 'string' },
      { name: 'AgeConfirmation15', dataType: 'boolean' },
      { name: 'TermsAndPrivacyConsent', dataType: 'boolean' },
      { name: 'VisitCount', dataType: 'int64' },
    ],
    users: [
      {
        id: SEED_USER_ID,
        userPrincipalName: SEED_USER_UPN,
        mail: SEED_USER_UPN,
        displayName: 'Seed User',
        password: SEED_USER_PASSWORD,
        identities: [{ signInType: 'emailAddress', issuerAssignedId: SEED_USER_UPN }],
      },
    ],
    apps: [
      {
        appId: WRITER_APP_ID,
        displayName: 'Contoso writer',
        isConfidential: true,
        secrets: [{ displayName: 'dev', value: WRITER_SECRET }],
      },
      {
        appId: SPA_APP_ID,
        displayName: 'Contoso SPA',
        isConfidential: false,
        redirectUris: [{ uri: SPA_REDIRECT, type: 'spa' }],
      },
    ],
  };
}

export interface WritesApp {
  app: FastifyInstance;
  config: Config;
  close(): Promise<void>;
}

/** Boot the consumer-shaped directory with `GRAPH_WRITES` on (override via `overrides`). */
export async function bootWritesApp(overrides: Partial<Config> = {}): Promise<WritesApp> {
  mkdirSync(TMP_DIR, { recursive: true });
  const dbPath = join(TMP_DIR, `${randomUUID()}.db`);
  const config = {
    ...makeTestConfig(dbPath),
    graphWrites: true,
    requirePassword: true,
    seedFile: 'test-directory.json',
    directory: parseDirectory(directoryDoc(), 'test-directory.json'),
    ...overrides,
  } as Config;
  const app = await buildApp(config, { signingKey: testSigningKey(config.tenantId) });
  return {
    app,
    config,
    close: async () => {
      await app.close();
      for (const suffix of ['', '-wal', '-shm']) {
        rmSync(`${dbPath}${suffix}`, { force: true, maxRetries: 5 });
      }
    },
  };
}

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

/** A real client_credentials token for the confidential app (app-only, Graph audience). */
export async function appOnlyToken(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'client_credentials',
      client_id: WRITER_APP_ID,
      client_secret: WRITER_SECRET,
      scope: 'https://graph.microsoft.com/.default',
    }),
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { access_token: string }).access_token;
}

/** Mint a delegated Graph token for `userId` with the given granted scope names. */
export async function delegatedToken(
  { app, config }: Pick<WritesApp, 'app' | 'config'>,
  userId: string,
  scopes: string[],
  audience: string = config.graphResourceId,
): Promise<string> {
  const user = app.store.users.getById(userId)!;
  const spa = app.store.apps.getByAppId(SPA_APP_ID)!;
  const claims = buildDelegatedAccessClaims({
    user,
    app: spa,
    tenantId: config.tenantId,
    issuer: config.issuer,
    audience,
    scopes,
    now: Math.floor(Date.now() / 1000),
    lifetimeSeconds: 3600,
  });
  return app.tokenService.mintAccessToken(config.tenantId, claims);
}

export function graphCall(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { payload: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

/** A body shaped like a typical consumer's create request. */
export function userBody(
  login: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    '@odata.type': '#microsoft.graph.user',
    displayName: `User ${login}`,
    identities: [
      { signInType: 'emailAddress', issuer: DOMAIN, issuerAssignedId: `${login}@example.dev` },
      { signInType: 'userName', issuer: DOMAIN, issuerAssignedId: login },
    ],
    mail: `${login}@example.dev`,
    passwordPolicies: 'DisablePasswordExpiration',
    passwordProfile: { forceChangePasswordNextSignIn: false, password: 'Passw0rd!x' },
    [EXT_LOGIN]: login,
    [EXT_AGE]: true,
    [EXT_TERMS]: true,
    ...overrides,
  };
}

const s256 = (v: string): string => createHash('sha256').update(v, 'ascii').digest('base64url');

/** Submit the hosted password form for `username`; the response is 302 only on success. */
export async function passwordSignIn(
  app: FastifyInstance,
  username: string,
  password: string,
  cookie?: string,
): Promise<LightMyRequestResponse> {
  const params = new URLSearchParams({
    client_id: SPA_APP_ID,
    response_type: 'code',
    redirect_uri: SPA_REDIRECT,
    scope: 'openid',
    code_challenge: s256('v'),
    code_challenge_method: 'S256',
  });
  const page = await app.inject({
    method: 'GET',
    url: `${AUTHORIZE_PATH}?${params.toString()}`,
    headers: cookie ? { cookie } : {},
  });
  const m = /name="__el_state" value="([^"]*)"/.exec(page.body);
  if (!m) throw new Error('signed state not found');
  const signedState = m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
  return app.inject({
    method: 'POST',
    url: AUTHORIZE_PATH,
    headers: FORM_HEADERS,
    payload: form({ __el_state: signedState, __el_username: username, __el_password: password }),
  });
}

/** Redeem a refresh token of the SPA; returns the token endpoint response. */
export function redeemRefresh(
  app: FastifyInstance,
  refreshToken: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: TOKEN_PATH,
    headers: FORM_HEADERS,
    payload: form({
      grant_type: 'refresh_token',
      client_id: SPA_APP_ID,
      refresh_token: refreshToken,
    }),
  });
}
