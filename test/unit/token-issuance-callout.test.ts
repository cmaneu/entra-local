import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/schema.js';
import {
  PROTECTED_CLAIMS,
  PROVIDE_CLAIMS_ACTION,
  TOKEN_ISSUANCE_DATA_TYPE,
  TOKEN_ISSUANCE_EVENT_TYPE,
  TokenIssuanceCalloutError,
  applyProvidedClaims,
  announceTokenIssuanceCallout,
  buildTokenIssuancePayload,
  createTokenIssuanceCallout,
  interpretTokenIssuanceResponse,
} from '../../src/identity/tokenIssuanceCallout.js';
import { SEED } from '../../src/store/seed.js';
import { servicePrincipalObjectId } from '../../src/tokens/claims.js';
import { buildTestStore, type TestStore } from '../helpers/buildTestStore.js';
import { makeTestConfig, TEST_TENANT_ID } from '../helpers/constants.js';

const JSON_TYPE = 'application/json';
const URL_WITH_QUERY = 'http://127.0.0.1:5999/claims?secret=hunter2&x=1';
const TOKEN = 'header.payload.signature-of-the-minted-token';
const RESOURCE_URI = `api://${SEED.appDaemonId}`;

const answer = (claims: unknown, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    data: {
      '@odata.type': 'microsoft.graph.onTokenIssuanceStartResponseData',
      actions: [{ '@odata.type': PROVIDE_CLAIMS_ACTION, claims, ...over }],
    },
  });
const GOOD_BODY = answer({ DateOfBirth: '01/01/2000', CustomRoles: ['Writer', 'Editor'] });

describe('buildTokenIssuancePayload', () => {
  let ts: TestStore;
  beforeEach(() => {
    ts = buildTestStore();
    ts.store.seed();
  });
  afterEach(() => ts.close());

  it('builds the reference payload', () => {
    const client = ts.store.apps.getByAppId(SEED.appSpaId)!;
    const user = ts.store.users.getById(SEED.userAliceId)!;
    const correlationId = '7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2918';
    const p = buildTokenIssuancePayload({
      tenantId: TEST_TENANT_ID,
      client,
      resource: { appId: SEED.appSpaId, registration: client },
      user,
      clientIp: '203.0.113.7',
      locale: 'en-GB',
      correlationId,
    });
    expect(Object.keys(p)).toEqual(['type', 'source', 'data']);
    expect(p.type).toBe(TOKEN_ISSUANCE_EVENT_TYPE);
    expect(p.type).toBe('microsoft.graph.authenticationEvent.tokenIssuanceStart');
    expect(p.source).toBe(`/tenants/${TEST_TENANT_ID}/applications/${SEED.appSpaId}`);
    expect(p.data['@odata.type']).toBe(TOKEN_ISSUANCE_DATA_TYPE);
    expect(p.data['@odata.type']).toBe('microsoft.graph.onTokenIssuanceStartCalloutData');
    expect(p.data.tenantId).toBe(TEST_TENANT_ID);
    expect(p.data.authenticationEventListenerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.data.customAuthenticationExtensionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.data.authenticationEventListenerId).not.toBe(p.data.customAuthenticationExtensionId);
    const ctx = p.data.authenticationContext;
    expect(ctx.correlationId).toBe(correlationId);
    expect(ctx.client).toEqual({ ip: '203.0.113.7', locale: 'en-gb', market: 'en-gb' });
    expect(ctx.protocol).toBe('OAUTH2.0');
    expect(ctx.clientServicePrincipal).toEqual({
      id: servicePrincipalObjectId(TEST_TENANT_ID, SEED.appSpaId),
      appId: SEED.appSpaId,
      appDisplayName: client.displayName,
      displayName: client.displayName,
    });
    expect(ctx.user).toMatchObject({
      id: user.id,
      userPrincipalName: user.userPrincipalName,
      displayName: user.displayName,
      userType: 'Member',
    });
    expect(ctx.user.createdDateTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  it('describes a resource without a registration by its identifier, with defaults', () => {
    const client = ts.store.apps.getByAppId(SEED.appSpaId)!;
    const user = ts.store.users.getById(SEED.userAliceId)!;
    const p = buildTokenIssuancePayload({
      tenantId: TEST_TENANT_ID,
      client,
      resource: { appId: 'https://graph.microsoft.com' },
      user,
    });
    const ctx = p.data.authenticationContext;
    expect(p.source).toBe(`/tenants/${TEST_TENANT_ID}/applications/https://graph.microsoft.com`);
    expect(ctx.resourceServicePrincipal.displayName).toBe('https://graph.microsoft.com');
    expect(ctx.client).toEqual({ ip: '127.0.0.1', locale: 'en-us', market: 'en-us' });
    expect(ctx.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('buildTokenIssuancePayload for the Graph resource', () => {
  it("sends Microsoft Graph's real appId and name instead of the configured resource id", () => {
    const ts = buildTestStore();
    ts.store.seed();
    const client = ts.store.apps.getByAppId(SEED.appSpaId)!;
    const user = ts.store.users.getById(SEED.userAliceId)!;
    const p = buildTokenIssuancePayload({
      tenantId: TEST_TENANT_ID,
      client,
      resource: { appId: 'https://graph.microsoft.com' },
      graphResourceId: 'https://graph.microsoft.com',
      user,
    });
    const graph = '00000003-0000-0000-c000-000000000000';
    expect(p.source).toBe(`/tenants/${TEST_TENANT_ID}/applications/${graph}`);
    expect(p.data.authenticationContext.resourceServicePrincipal).toMatchObject({
      appId: graph,
      appDisplayName: 'Microsoft Graph',
      displayName: 'Microsoft Graph',
    });
  });
});

describe('interpretTokenIssuanceResponse', () => {
  const claimsOf = (body: string) => {
    const r = interpretTokenIssuanceResponse(200, JSON_TYPE, body);
    return r.ok ? r.claims : r;
  };

  it('accepts the reference answer, with strings and string arrays', () => {
    expect(claimsOf(GOOD_BODY)).toEqual({
      DateOfBirth: '01/01/2000',
      CustomRoles: ['Writer', 'Editor'],
    });
    expect(claimsOf(answer({}))).toEqual({});
  });

  it('accepts a content type with a charset and a leading # on the action type', () => {
    const body = answer({ a: 'b' }, { '@odata.type': `#${PROVIDE_CLAIMS_ACTION}` });
    expect(interpretTokenIssuanceResponse(200, 'application/json; charset=utf-8', body).ok).toBe(
      true,
    );
  });

  it('maps the shared failures to the 1003xxx codes', () => {
    const fail = (s: number, ct: string | null, b: string) =>
      interpretTokenIssuanceResponse(s, ct, b);
    expect(fail(500, JSON_TYPE, 'x')).toMatchObject({ errorCode: 1003002, retryable: true });
    expect(fail(204, null, '')).toMatchObject({ errorCode: 1003002, retryable: false });
    expect(fail(200, 'text/html', GOOD_BODY)).toMatchObject({ errorCode: 1003006 });
    expect(fail(200, JSON_TYPE, '')).toMatchObject({ errorCode: 1003009 });
    expect(fail(200, JSON_TYPE, '{ nope')).toMatchObject({ errorCode: 1003003 });
  });

  it('rejects a wrong action count and a wrong action type', () => {
    expect(claimsOf('{"data":{"actions":[]}}')).toMatchObject({ errorCode: 1003010 });
    expect(claimsOf('{"data":{}}')).toMatchObject({ errorCode: 1003010 });
    const two = JSON.stringify({
      data: { actions: [{ '@odata.type': PROVIDE_CLAIMS_ACTION, claims: {} }, {}] },
    });
    expect(claimsOf(two)).toMatchObject({ errorCode: 1003010 });
    expect(claimsOf(answer({}, { '@odata.type': 'microsoft.graph.other' }))).toMatchObject({
      errorCode: 1003012,
    });
  });

  it('rejects missing or null claims, an empty key, and unsupported value types', () => {
    expect(claimsOf(answer(undefined))).toMatchObject({ errorCode: 1003007 });
    expect(claimsOf(answer(null))).toMatchObject({ errorCode: 1003007 });
    expect(claimsOf(answer(['x']))).toMatchObject({ errorCode: 1003003 });
    expect(claimsOf(answer({ '': 'x' }))).toMatchObject({ errorCode: 1003026 });
    expect(claimsOf(answer({ b: true }))).toMatchObject({ errorCode: 1003003 });
    expect(claimsOf(answer({ n: 5 }))).toMatchObject({ errorCode: 1003003 });
    expect(claimsOf(answer({ o: { a: 'b' } }))).toMatchObject({ errorCode: 1003003 });
    expect(claimsOf(answer({ mixed: ['a', 1] }))).toMatchObject({ errorCode: 1003003 });
  });

  it('keeps the claims within 3 KB (keys and values together)', () => {
    expect(claimsOf(answer({ k: 'x'.repeat(3 * 1024 - 1) }))).toEqual({
      k: 'x'.repeat(3 * 1024 - 1),
    });
    expect(claimsOf(answer({ k: 'x'.repeat(3 * 1024) }))).toMatchObject({ errorCode: 1003025 });
  });
});

describe('applyProvidedClaims', () => {
  it('adds claims and never overwrites a protected one', () => {
    const target: Record<string, unknown> = { sub: 'real', name: 'Alice' };
    const dropped = applyProvidedClaims(target, {
      sub: 'evil',
      extra: 'yes',
      roles: ['admin'],
      Scp: 'x',
    });
    expect(dropped.sort()).toEqual(['Scp', 'roles', 'sub']);
    expect(target).toEqual({ sub: 'real', name: 'Alice', extra: 'yes' });
  });

  it('protects the documented claims', () => {
    const documented = [
      'iss',
      'aud',
      'sub',
      'oid',
      'tid',
      'exp',
      'iat',
      'nbf',
      'ver',
      'azp',
      'appid',
      'scp',
      'roles',
      'nonce',
      'auth_time',
      'uti',
      'rh',
      'sid',
    ];
    for (const name of documented) expect(PROTECTED_CLAIMS).toContain(name);
  });
});

describe('applyProvidedClaims restricted claim set', () => {
  it('drops groups, email, preferred_username, wids and xms_* (case-insensitive)', () => {
    const target: Record<string, unknown> = { email: 'real@x.dev', groups: ['g1'] };
    const dropped = applyProvidedClaims(target, {
      groups: ['evil'],
      Email: 'evil@x.dev',
      preferred_username: 'evil',
      wids: ['evil'],
      xms_foo: 'x',
      XMS_Bar: 'x',
      tenant_id: 'x',
      name: 'Allowed',
      given_name: 'Allowed',
      family_name: 'Allowed',
    });
    expect(dropped.sort()).toEqual(
      ['Email', 'XMS_Bar', 'groups', 'preferred_username', 'tenant_id', 'wids', 'xms_foo'].sort(),
    );
    expect(target).toEqual({
      email: 'real@x.dev',
      groups: ['g1'],
      name: 'Allowed',
      given_name: 'Allowed',
      family_name: 'Allowed',
    });
  });

  it('lets a callout claim replace an extension_* optional claim of the same name, keeps others', () => {
    const ext = 'extension_dddddddd111100000000000000000001_Company';
    const other = 'extension_dddddddd111100000000000000000001_Points';
    const target: Record<string, unknown> = { [ext]: 'Acme', [other]: 7 };
    const dropped = applyProvidedClaims(target, { [ext]: 'FromReceiver', extra: 'ok' });
    expect(dropped).toEqual([]);
    expect(target).toEqual({ [ext]: 'FromReceiver', [other]: 7, extra: 'ok' });
  });

  it('does not treat extension_* as restricted (only xms_ is a prefix)', () => {
    expect(PROTECTED_CLAIMS).not.toContain('name');
    expect(PROTECTED_CLAIMS).toContain('groups');
  });
});

describe('createTokenIssuanceCallout', () => {
  let ts: TestStore;
  beforeEach(() => {
    ts = buildTestStore();
    ts.store.seed();
  });
  afterEach(() => ts.close());

  type Step = { status: number; body?: string } | { hang: true } | { reject: Error };
  interface Call {
    url: string;
    init: RequestInit;
  }

  function scripted(steps: Step[]): { fetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const step = steps[Math.min(calls.length, steps.length - 1)]!;
      calls.push({ url: String(input), init: init! });
      if ('reject' in step) return Promise.reject(step.reject);
      if ('hang' in step) {
        return new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return Promise.resolve(
        new Response(step.body ?? GOOD_BODY, {
          status: step.status,
          headers: { 'content-type': JSON_TYPE },
        }),
      );
    };
    return { fetch: fn as typeof fetch, calls };
  }

  function setup(steps: Step[], over: { appIds?: string[]; resource?: string } = {}) {
    const config: Config = {
      ...makeTestConfig(ts.dbPath),
      tokenIssuanceCallout: {
        url: URL_WITH_QUERY,
        resource: over.resource ?? RESOURCE_URI,
        timeoutMs: 200,
        maxRetries: 1,
        appIds: over.appIds ?? [],
      },
    };
    const lines: string[] = [];
    const log = {
      info: (m: string) => lines.push(`info ${m}`),
      warn: (m: string) => lines.push(`warn ${m}`),
      error: (m: string) => lines.push(`error ${m}`),
    };
    const minted: string[] = [];
    const s = scripted(steps);
    const callout = createTokenIssuanceCallout({
      config,
      store: ts.store,
      mintToken: (aud) => {
        minted.push(aud);
        return Promise.resolve(TOKEN);
      },
      log,
      fetch: s.fetch,
    });
    const ctx = () => ({
      tenantId: TEST_TENANT_ID,
      client: ts.store.apps.getByAppId(SEED.appSpaId)!,
      resource: { appId: SEED.appSpaId },
      user: ts.store.users.getById(SEED.userAliceId)!,
    });
    return { callout, calls: s.calls, lines, minted, config, log, ctx };
  }

  it('posts the payload with the bearer token and returns the claims', async () => {
    const t = setup([{ status: 200 }]);
    expect(await t.callout.provideClaims(t.ctx())).toEqual({
      DateOfBirth: '01/01/2000',
      CustomRoles: ['Writer', 'Editor'],
    });
    expect(t.calls).toHaveLength(1);
    const { url, init } = t.calls[0]!;
    expect(url).toBe(URL_WITH_QUERY);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(init.body as string) as { type: string };
    expect(body.type).toBe(TOKEN_ISSUANCE_EVENT_TYPE);
    expect(t.minted).toEqual([SEED.appDaemonId]);
  });

  it('retries a 5xx once, then fails with the 1003002 error', async () => {
    const t = setup([{ status: 503 }]);
    const err = await t.callout.provideClaims(t.ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TokenIssuanceCalloutError);
    expect(err).toMatchObject({ errorCode: 1003002 });
    expect((err as TokenIssuanceCalloutError).description).toBe(
      'AADSTS1100001: Non-retryable error has occurred. Custom extension error 1003002.',
    );
    expect(t.calls).toHaveLength(2);
  });

  it('does not retry a malformed answer', async () => {
    const t = setup([{ status: 200, body: answer(null) }]);
    await expect(t.callout.provideClaims(t.ctx())).rejects.toMatchObject({ errorCode: 1003007 });
    expect(t.calls).toHaveLength(1);
  });

  it('times out and reports a connection error', async () => {
    const hang = setup([{ hang: true }]);
    await expect(hang.callout.provideClaims(hang.ctx())).rejects.toMatchObject({
      errorCode: 1003005,
    });
    const down = setup([{ reject: new Error('connect ECONNREFUSED') }]);
    await expect(down.callout.provideClaims(down.ctx())).rejects.toMatchObject({
      errorCode: 1003027,
    });
  });

  it('reports an unregistered resource without calling', async () => {
    const t = setup([{ status: 200 }], { resource: 'api://nobody' });
    await expect(t.callout.provideClaims(t.ctx())).rejects.toMatchObject({ errorCode: 1003016 });
    expect(t.calls).toHaveLength(0);
  });

  it('applies to every app by default and only to the listed ones otherwise', () => {
    expect(setup([{ status: 200 }]).callout.appliesTo(SEED.appSpaId)).toBe(true);
    const only = setup([{ status: 200 }], { appIds: [SEED.appSpaId.toUpperCase()] }).callout;
    expect(only.appliesTo(SEED.appSpaId)).toBe(true);
    expect(only.appliesTo(SEED.appDaemonId)).toBe(false);
  });

  it('never logs the token, the Authorization header or the URL query', async () => {
    const t = setup([{ status: 500, body: `echo ${TOKEN} ${URL_WITH_QUERY} hunter2` }]);
    await t.callout.provideClaims(t.ctx()).catch(() => undefined);
    const all = t.lines.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('?secret');
    expect(all).toContain('Token issuance callout attempt 1/2');
    expect(all).toContain('http://127.0.0.1:5999/claims');
  });

  it('announces itself without the query and warns about an unknown resource', () => {
    const t = setup([{ status: 200 }], { resource: 'api://nobody' });
    announceTokenIssuanceCallout(t.config.tokenIssuanceCallout!, ts.store, t.log);
    expect(t.lines[0]).toContain('Token issuance callout enabled: http://127.0.0.1:5999/claims');
    expect(t.lines[0]).not.toContain('hunter2');
    expect(t.lines[1]).toMatch(/^warn .*matches no registered application/);
  });
});
