import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/schema.js';
import type { CodeDeliveryRequest } from '../../src/identity/codeDelivery.js';
import {
  CONTINUE_ACTION,
  OTP_SEND_DATA_TYPE,
  OTP_SEND_EVENT_TYPE,
  announceOtpCallout,
  buildOtpSendPayload,
  createOtpCalloutSender,
  interpretOtpSendResponse,
} from '../../src/identity/otpCallout.js';
import {
  describeCalloutTarget,
  resolveCalloutAudience,
} from '../../src/identity/customExtension.js';
import { SEED } from '../../src/store/seed.js';
import { servicePrincipalObjectId } from '../../src/tokens/claims.js';
import { buildTestStore, type TestStore } from '../helpers/buildTestStore.js';
import { makeTestConfig, TEST_TENANT_ID } from '../helpers/constants.js';

const GOOD_BODY = JSON.stringify({
  data: {
    '@odata.type': 'microsoft.graph.OnOtpSendResponseData',
    actions: [{ '@odata.type': CONTINUE_ACTION }],
  },
});
const JSON_TYPE = 'application/json';
const URL_WITH_QUERY = 'http://127.0.0.1:5999/email/otp/callback?secret=hunter2&x=1';
const TOKEN = 'header.payload.signature-of-the-minted-token';
const RESOURCE_URI = `api://${SEED.appDaemonId}`;

const REQ: CodeDeliveryRequest = {
  requestType: 'signUp',
  channel: 'email',
  to: 'new.user@example.test',
  code: '12345678',
  clientId: SEED.appSpaId,
  surface: 'native',
};

describe('buildOtpSendPayload', () => {
  it('builds the documented payload with the documented field sources', () => {
    const correlationId = '7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2918';
    const p = buildOtpSendPayload(
      { ...REQ, correlationId, clientIp: '203.0.113.7', locale: 'en-GB' },
      { tenantId: TEST_TENANT_ID },
    );
    expect(Object.keys(p)).toEqual(['type', 'source', 'data']);
    expect(p.type).toBe(OTP_SEND_EVENT_TYPE);
    expect(p.type).toBe('microsoft.graph.authenticationEvent.emailOtpSend');
    expect(p.source).toBe(`/tenants/${TEST_TENANT_ID}/applications/${SEED.appSpaId}`);
    expect(p.data['@odata.type']).toBe(OTP_SEND_DATA_TYPE);
    expect(p.data.otpContext).toEqual({ identifier: REQ.to, onetimecode: REQ.code });
    expect(p.data.tenantId).toBe(TEST_TENANT_ID);
    const ctx = p.data.authenticationContext;
    expect(ctx.correlationId).toBe(correlationId);
    expect(ctx.client).toEqual({ ip: '203.0.113.7', locale: 'en-gb', market: 'en-gb' });
    expect(ctx.protocol).toBe('OAUTH2.0');
    expect(ctx.requestType).toBe('signUp');
    expect(ctx.clientServicePrincipal.id).toBe(
      servicePrincipalObjectId(TEST_TENANT_ID, SEED.appSpaId),
    );
    expect(ctx.clientServicePrincipal.appId).toBe(SEED.appSpaId);
    expect(ctx.resourceServicePrincipal).toEqual(ctx.clientServicePrincipal);
  });

  it('keeps listener and extension ids stable per tenant and distinct from each other', () => {
    const a = buildOtpSendPayload(REQ, { tenantId: TEST_TENANT_ID }).data;
    const b = buildOtpSendPayload(REQ, { tenantId: TEST_TENANT_ID }).data;
    expect(a.authenticationEventListenerId).toBe(b.authenticationEventListenerId);
    expect(a.customAuthenticationExtensionId).toBe(b.customAuthenticationExtensionId);
    expect(a.authenticationEventListenerId).not.toBe(a.customAuthenticationExtensionId);
  });

  it('generates a GUID correlation id when the request id is not a GUID', () => {
    const ctx = (id?: string) =>
      buildOtpSendPayload(id === undefined ? REQ : { ...REQ, correlationId: id }, {
        tenantId: TEST_TENANT_ID,
      }).data.authenticationContext;
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(ctx('req-9').correlationId).toMatch(guid);
    expect(ctx('req-9').correlationId).not.toBe('req-9');
    expect(ctx().correlationId).toMatch(guid);
  });

  it('falls back to en-us and 127.0.0.1, and uses the app display name when known', () => {
    const p = buildOtpSendPayload(REQ, { tenantId: TEST_TENANT_ID });
    expect(p.data.authenticationContext.client).toEqual({
      ip: '127.0.0.1',
      locale: 'en-us',
      market: 'en-us',
    });
    expect(p.data.authenticationContext.clientServicePrincipal.displayName).toBe(SEED.appSpaId);
  });

  it.each(['signUp', 'signIn', 'passwordReset'] as const)('passes requestType %s verbatim', (t) => {
    const p = buildOtpSendPayload({ ...REQ, requestType: t }, { tenantId: TEST_TENANT_ID });
    expect(p.data.authenticationContext.requestType).toBe(t);
  });
});

describe('interpretOtpSendResponse', () => {
  const fail = (status: number, ct: string | null, body: string) =>
    interpretOtpSendResponse(status, ct, body) as {
      ok: false;
      errorCode: number;
      retryable: boolean;
    };

  it('accepts a 200 JSON answer with one continueWithDefaultBehavior action', () => {
    expect(interpretOtpSendResponse(200, JSON_TYPE, GOOD_BODY)).toEqual({ ok: true });
    expect(interpretOtpSendResponse(200, 'Application/JSON; charset=utf-8', GOOD_BODY)).toEqual({
      ok: true,
    });
  });

  it('accepts the action type with a leading # and any case', () => {
    for (const type of [`#${CONTINUE_ACTION}`, CONTINUE_ACTION.toLowerCase()]) {
      const body = JSON.stringify({ data: { actions: [{ '@odata.type': type }] } });
      expect(interpretOtpSendResponse(200, JSON_TYPE, body)).toEqual({ ok: true });
    }
  });

  it('maps every failure to its Entra extension error code', () => {
    expect(fail(204, null, '')).toMatchObject({ errorCode: 1003002, retryable: false });
    expect(fail(201, JSON_TYPE, GOOD_BODY)).toMatchObject({ errorCode: 1003002, retryable: false });
    expect(fail(500, JSON_TYPE, 'boom')).toMatchObject({ errorCode: 1003002, retryable: true });
    expect(fail(503, null, '')).toMatchObject({ errorCode: 1003002, retryable: true });
    expect(fail(401, JSON_TYPE, '{}')).toMatchObject({ errorCode: 1003002, retryable: false });
    expect(fail(302, null, '')).toMatchObject({ errorCode: 1003002, retryable: false });
    expect(fail(200, 'text/html', GOOD_BODY)).toMatchObject({ errorCode: 1003006 });
    expect(fail(200, null, GOOD_BODY)).toMatchObject({ errorCode: 1003006 });
    expect(fail(200, JSON_TYPE, '')).toMatchObject({ errorCode: 1003009 });
    expect(fail(200, JSON_TYPE, '{ not json')).toMatchObject({ errorCode: 1003003 });
    expect(fail(200, JSON_TYPE, '{"data":{"actions":[]}}')).toMatchObject({ errorCode: 1003010 });
    expect(fail(200, JSON_TYPE, '{"data":{}}')).toMatchObject({ errorCode: 1003010 });
    const two = JSON.stringify({
      data: { actions: [{ '@odata.type': CONTINUE_ACTION }, { '@odata.type': CONTINUE_ACTION }] },
    });
    expect(fail(200, JSON_TYPE, two)).toMatchObject({ errorCode: 1003010 });
    const wrong = JSON.stringify({
      data: { actions: [{ '@odata.type': 'microsoft.graph.other' }] },
    });
    expect(fail(200, JSON_TYPE, wrong)).toMatchObject({ errorCode: 1003012, retryable: false });
  });
});

describe('describeCalloutTarget', () => {
  it('keeps origin and path and drops the query', () => {
    expect(describeCalloutTarget(URL_WITH_QUERY)).toBe('http://127.0.0.1:5999/email/otp/callback');
  });
});

describe('createOtpCalloutSender', () => {
  let ts: TestStore;
  beforeEach(() => {
    ts = buildTestStore();
    ts.store.seed();
  });
  afterEach(() => ts.close());

  interface Call {
    url: string;
    init: RequestInit;
  }
  type Step =
    | { status: number; contentType?: string | null; body?: string }
    | { hang: true }
    | { reject: Error };

  /** A scripted fetch: one step per call; the last step repeats. */
  function scripted(steps: Step[]): { fetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const step = steps[Math.min(calls.length, steps.length - 1)]!;
      calls.push({ url: String(input), init: init! });
      if ('reject' in step) return Promise.reject(step.reject);
      if ('hang' in step) {
        return new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => {
            reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
          });
        });
      }
      const headers = new Headers();
      if (step.contentType !== null) headers.set('content-type', step.contentType ?? JSON_TYPE);
      return Promise.resolve(
        new Response(step.body ?? GOOD_BODY, { status: step.status, headers }),
      );
    };
    return { fetch: fn as typeof fetch, calls };
  }

  function setup(
    steps: Step[],
    over: {
      timeoutMs?: number;
      maxRetries?: number;
      resource?: string;
      url?: string;
      token?: string;
    } = {},
  ) {
    const config: Config = {
      ...makeTestConfig(ts.dbPath),
      otpSendCallout: {
        url: over.url ?? URL_WITH_QUERY,
        resource: over.resource ?? RESOURCE_URI,
        timeoutMs: over.timeoutMs ?? 200,
        maxRetries: over.maxRetries ?? 1,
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
    const sender = createOtpCalloutSender({
      config,
      store: ts.store,
      mintToken: (aud) => {
        minted.push(aud);
        return Promise.resolve(over.token ?? TOKEN);
      },
      log,
      fetch: s.fetch,
    });
    return { sender, calls: s.calls, lines, minted, config, log };
  }

  const ok: Step = { status: 200 };

  it('posts the payload with the bearer token and delivers on a 200 answer', async () => {
    const t = setup([ok]);
    expect(await t.sender.send(REQ)).toEqual({ delivered: true });
    expect(t.calls).toHaveLength(1);
    const { url, init } = t.calls[0]!;
    expect(url).toBe(URL_WITH_QUERY);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(init.body as string) as { data: { otpContext: unknown } };
    expect(body.data.otpContext).toEqual({ identifier: REQ.to, onetimecode: REQ.code });
    expect(t.minted).toEqual([SEED.appDaemonId]);
  });

  it('resolves the resource by app id as well as by app id URI', () => {
    expect(resolveCalloutAudience(ts.store, RESOURCE_URI)).toBe(SEED.appDaemonId);
    expect(resolveCalloutAudience(ts.store, SEED.appDaemonId)).toBe(SEED.appDaemonId);
    expect(resolveCalloutAudience(ts.store, 'api://nobody')).toBeUndefined();
  });

  it('retries a timeout once and delivers on the second answer', async () => {
    const t = setup([{ hang: true }, ok]);
    expect(await t.sender.send(REQ)).toEqual({ delivered: true });
    expect(t.calls).toHaveLength(2);
    expect(t.minted).toHaveLength(1);
    expect(t.lines.some((l) => l.startsWith('warn') && l.includes('attempt 1/2'))).toBe(true);
    expect(t.lines.some((l) => l.includes('1003005'))).toBe(true);
  });

  it('fails with 1003005 after two timeouts', async () => {
    const t = setup([{ hang: true }]);
    expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003005 });
    expect(t.calls).toHaveLength(2);
    expect(t.lines.filter((l) => l.startsWith('error'))).toHaveLength(1);
  });

  it('makes one call when maxRetries is 0', async () => {
    const t = setup([{ hang: true }], { maxRetries: 0 });
    expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003005 });
    expect(t.calls).toHaveLength(1);
  });

  it('retries a 5xx but not a 4xx', async () => {
    const five = setup([{ status: 500, body: 'oops' }]);
    expect(await five.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003002 });
    expect(five.calls).toHaveLength(2);
    const four = setup([{ status: 401, body: '{}' }]);
    expect(await four.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003002 });
    expect(four.calls).toHaveLength(1);
  });

  it('does not retry a 200 with an invalid body (it would send a second e-mail)', async () => {
    const t = setup([{ status: 200, body: '{"data":{"actions":[]}}' }]);
    expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003010 });
    expect(t.calls).toHaveLength(1);
  });

  it('reports a rejected fetch as 1003027 and retries it', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const t = setup([{ reject: Object.assign(new TypeError('fetch failed'), { cause }) }]);
    expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003027 });
    expect(t.calls).toHaveLength(2);
    expect(t.lines.join('\n')).toContain('ECONNREFUSED');
  });

  it('fails with 1003016 and makes no call when the resource is not registered', async () => {
    const t = setup([ok], { resource: 'api://nobody' });
    expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003016 });
    expect(t.calls).toHaveLength(0);
    expect(t.minted).toHaveLength(0);
  });

  it('turns a failing token mint into 1003001', async () => {
    const t = setup([ok]);
    const sender = createOtpCalloutSender({
      config: t.config,
      store: ts.store,
      mintToken: () => Promise.reject(new Error('no signing key')),
      log: t.log,
      fetch: scripted([ok]).fetch,
    });
    expect(await sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003001 });
  });

  /** True when any `size` consecutive characters of `secret` occur in `text`. */
  const leaksFragment = (text: string, secret: string, size = 16): boolean => {
    for (let i = 0; i + size <= secret.length; i++) {
      if (text.includes(secret.slice(i, i + size))) return true;
    }
    return false;
  };

  it('scrubs the whole body before cutting it: a long token or query key echoed across the cut never leaks', async () => {
    const seg = (n: number, c: string): string => c.repeat(n).replace(/(.{7})/g, '$1Ab3');
    const longToken = [seg(60, 'a'), seg(200, 'q'), seg(80, 'z')].join('.');
    const key = 'K3y-' + seg(40, 'm');
    const url = `http://127.0.0.1:5999/cb?code=${encodeURIComponent(key)}&x=1`;
    expect(longToken.length).toBeGreaterThan(300);
    // The cut falls inside the echoed token (the filler is 150 characters), and the key comes back
    // without the '?' and reordered.
    const body = `${'f'.repeat(150)}${longToken} x=1&code=${key} ${encodeURIComponent(key)}`;
    for (const status of [401, 500]) {
      const t = setup([{ status, body }], { token: longToken, url });
      expect(await t.sender.send(REQ)).toMatchObject({ delivered: false, errorCode: 1003002 });
      const all = t.lines.join('\n');
      expect(all).toContain('HTTP ' + status);
      expect(leaksFragment(all, longToken)).toBe(false);
      expect(leaksFragment(all, key)).toBe(false);
      expect(all).not.toContain('?code');
    }
  });

  it('resolves the resource case-insensitively (GUID and app id URI)', () => {
    expect(resolveCalloutAudience(ts.store, SEED.appDaemonId.toUpperCase())).toBe(SEED.appDaemonId);
    expect(resolveCalloutAudience(ts.store, RESOURCE_URI.toUpperCase())).toBe(SEED.appDaemonId);
  });

  it('never logs the token, the Authorization header or the URL query', async () => {
    const runs = [
      setup([ok]),
      setup([{ hang: true }]),
      setup([{ status: 500, body: `echo ${TOKEN} ${URL_WITH_QUERY}` }]),
      setup([
        {
          reject: Object.assign(new TypeError(`fetch failed ${URL_WITH_QUERY} ${TOKEN}`), {}),
        },
      ]),
    ];
    for (const t of runs) await t.sender.send(REQ);
    const all = runs.flatMap((t) => t.lines).join('\n');
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(TOKEN);
    expect(all.toLowerCase()).not.toContain('bearer');
    expect(all.toLowerCase()).not.toContain('authorization');
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('?secret');
    expect(all).toContain('http://127.0.0.1:5999/email/otp/callback');
  });

  it('announces the target at start-up and warns about an unregistered resource', () => {
    const t = setup([ok]);
    const lines: string[] = [];
    const log = {
      info: (m: string) => lines.push(`info ${m}`),
      warn: (m: string) => lines.push(`warn ${m}`),
      error: (m: string) => lines.push(`error ${m}`),
    };
    announceOtpCallout(t.config.otpSendCallout!, ts.store, log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('http://127.0.0.1:5999/email/otp/callback');
    expect(lines[0]).not.toContain('hunter2');
    announceOtpCallout({ ...t.config.otpSendCallout!, resource: 'api://nobody' }, ts.store, log);
    expect(lines.filter((l) => l.startsWith('warn'))).toHaveLength(1);
  });
});
