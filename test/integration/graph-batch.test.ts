import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphMessages } from '../../src/graph/errors.js';
import {
  SEED_USER_ID,
  appOnlyToken,
  bootWritesApp,
  delegatedToken,
  graphCall,
  userBody,
  type WritesApp,
} from '../helpers/graphWrites.js';

/**
 * Integration tests for `POST /v1.0/$batch`: envelope validation, ordering and dependencies,
 * per-request errors, host handling and the request sequences of a Graph SDK consumer (create
 * batch, delete batch, permanent erase, disable and revoke).
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

interface BatchResponse {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

interface BatchResult {
  status: number;
  responses: BatchResponse[];
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

let ctx: WritesApp;
let token: string;

beforeEach(async () => {
  ctx = await bootWritesApp();
  token = await appOnlyToken(ctx.app);
});

afterEach(async () => {
  await ctx?.close();
});

async function batch(
  requests: unknown,
  opts: { url?: string; bearer?: string | null; headers?: Record<string, string> } = {},
): Promise<BatchResult> {
  const res = await graphCall(
    ctx.app,
    'POST',
    opts.url ?? '/graph/v1.0/$batch',
    opts.bearer === null ? undefined : (opts.bearer ?? token),
    { requests },
    opts.headers,
  );
  const json = res.body === '' ? undefined : res.json();
  return { status: res.statusCode, responses: json?.responses ?? [], json };
}

const post = (id: string, login: string, overrides: Record<string, unknown> = {}) => ({
  id,
  method: 'POST',
  url: '/users',
  headers: JSON_HEADERS,
  body: userBody(login, overrides),
});

describe('envelope', () => {
  it('requires a Graph token', async () => {
    const r = await batch([{ id: '1', method: 'GET', url: '/users' }], { bearer: null });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('InvalidAuthenticationToken');
  });

  it('rejects malformed envelopes with 400 BadRequest', async () => {
    const get = (id: unknown) => ({ id, method: 'GET', url: '/users' });
    const bad: [string, unknown][] = [
      ['empty list', []],
      ['not a list', 'x'],
      ['non-string id', [get(1)]],
      ['empty id', [get('')]],
      ['duplicate id', [get('a'), get('a')]],
      ['unknown method', [{ id: 'a', method: 'TRACE', url: '/users' }]],
      ['no url', [{ id: 'a', method: 'GET' }]],
      ['non-object item', ['x']],
      ['dependsOn not a list', [{ ...get('a'), dependsOn: 'b' }]],
    ];
    for (const [name, requests] of bad) {
      const r = await batch(requests);
      expect(r.status, name).toBe(400);
      expect(r.json.error.code, name).toBe('BadRequest');
      expect(r.json.error.message, name).toBe(GraphMessages.invalidBatch);
      expect(r.json.error.innerError['request-id'], name).toBeTruthy();
    }
    const noBody = await graphCall(ctx.app, 'POST', '/graph/v1.0/$batch', token);
    expect(noBody.statusCode).toBe(400);
    const notObject = await graphCall(ctx.app, 'POST', '/graph/v1.0/$batch', token, []);
    expect(notObject.statusCode).toBe(400);
  });

  it('accepts 20 requests and rejects 21', async () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `r${i}`, method: 'GET', url: '/users?$top=1' }));
    const ok = await batch(mk(20));
    expect(ok.status).toBe(200);
    expect(ok.responses).toHaveLength(20);
    const over = await batch(mk(21));
    expect(over.status).toBe(400);
    expect(over.json.error.message).toBe(GraphMessages.batchLimit);
  });

  it('G6: ids are unique case-insensitively, a duplicate fails the whole batch', async () => {
    const r = await batch([
      post('Step', 'g6'),
      { id: 'step', method: 'GET', url: '/users?$top=1' },
    ]);
    expect(r.status).toBe(400);
    expect(ctx.app.store.users.findBySignInName('g6@example.dev')).toBeUndefined();
  });
});

describe('execution', () => {
  it('returns responses in request order with mixed statuses', async () => {
    const r = await batch([
      post('1', 'mix', { userPrincipalName: 'mix@example.dev' }),
      { id: '2', method: 'GET', url: '/users/mix@example.dev?$select=id' },
      { id: '3', method: 'DELETE', url: '/users/00000000-0000-0000-0000-000000000000' },
      {
        id: '4',
        method: 'PATCH',
        url: '/users/mix@example.dev',
        headers: JSON_HEADERS,
        body: { displayName: 'Mixed' },
      },
    ]);
    expect(r.status).toBe(200);
    expect(r.responses.map((x) => [x.id, x.status])).toEqual([
      ['1', 201],
      ['2', 200],
      ['3', 404],
      ['4', 204],
    ]);
    expect(r.responses[0]!.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.responses[1]!.body.id).toBe(r.responses[0]!.body.id);
    expect(r.responses[2]!.body.error.code).toBe('Request_ResourceNotFound');
  });

  it('uses string ids and string header values; Content-Type only with a body; 204 has no body', async () => {
    const r = await batch([
      post('a', 'hdr', { userPrincipalName: 'hdr@example.dev' }),
      { id: 'b', method: 'DELETE', url: '/users/hdr@example.dev' },
      { id: 'c', method: 'DELETE', url: '/users/00000000-0000-0000-0000-000000000000' },
    ]);
    for (const x of r.responses) expect(typeof x.id).toBe('string');
    expect(r.responses[0]!.headers).toEqual(JSON_HEADERS);
    expect(r.responses[1]).toEqual({ id: 'b', status: 204 });
    expect(r.responses[2]!.headers).toEqual(JSON_HEADERS);
    for (const x of r.responses) {
      for (const v of Object.values(x.headers ?? {})) expect(typeof v).toBe('string');
    }
  });

  it('ignores the step headers: the outer Authorization decides', async () => {
    const r = await batch([
      {
        id: '1',
        method: 'GET',
        url: '/users?$top=1',
        headers: { Authorization: 'Bearer garbage', Accept: 'text/plain', 'Content-Length': '999' },
      },
    ]);
    expect(r.responses[0]!.status).toBe(200);
  });

  it('G7: dependsOn may name a later request; it runs first, responses keep request order', async () => {
    const r = await batch([
      {
        id: '1',
        method: 'PATCH',
        url: '/users/fwd@example.dev',
        headers: JSON_HEADERS,
        body: { displayName: 'Forward' },
        dependsOn: ['2'],
      },
      post('2', 'fwd', { userPrincipalName: 'fwd@example.dev' }),
    ]);
    expect(r.responses.map((x) => [x.id, x.status])).toEqual([
      ['1', 204],
      ['2', 201],
    ]);
    expect(ctx.app.store.users.getByUpn('fwd@example.dev')?.displayName).toBe('Forward');
  });

  it('G7: a chain runs in dependency order and a failed dependency answers 424 with a body', async () => {
    const r = await batch([
      {
        id: '3',
        method: 'GET',
        url: '/users/00000000-0000-0000-0000-000000000000',
        dependsOn: ['2'],
      },
      {
        id: '2',
        method: 'DELETE',
        url: '/users/00000000-0000-0000-0000-000000000000',
        dependsOn: ['1'],
      },
      post('1', 'chain'),
      { id: '4', method: 'GET', url: '/users?$top=1', dependsOn: ['1'] },
    ]);
    expect(r.responses.map((x) => [x.id, x.status])).toEqual([
      ['3', 424],
      ['2', 404],
      ['1', 201],
      ['4', 200],
    ]);
    expect(r.responses[0]!.body.error.code).toBe('FailedDependency');
    expect(r.responses[0]!.body.error.message).toBe(GraphMessages.failedDependency);
  });

  it('G7: unknown ids and cycles fail the whole batch with 400', async () => {
    const get = (id: string, dependsOn: string[]) => ({
      id,
      method: 'GET',
      url: '/users?$top=1',
      dependsOn,
    });
    for (const [name, requests] of [
      ['unknown', [get('a', ['nope'])]],
      ['self', [get('a', ['a'])]],
      ['two-cycle', [get('a', ['b']), get('b', ['a'])]],
      ['three-cycle', [get('a', ['b']), get('b', ['c']), get('c', ['a'])]],
    ] as const) {
      const r = await batch(requests);
      expect(r.status, name).toBe(400);
      expect(r.json.error.code, name).toBe('BadRequest');
    }
  });

  it('G8: a body needs headers Content-Type: application/json, else that request is 400', async () => {
    const body = { displayName: 'Hdr' };
    await batch([post('p', 'g8', { userPrincipalName: 'g8@example.dev' })]);
    const r = await batch([
      { id: '1', method: 'PATCH', url: '/users/g8@example.dev', body },
      { id: '2', method: 'PATCH', url: '/users/g8@example.dev', headers: {}, body },
      {
        id: '3',
        method: 'PATCH',
        url: '/users/g8@example.dev',
        headers: { 'content-type': 'text/plain' },
        body,
      },
      {
        id: '4',
        method: 'PATCH',
        url: '/users/g8@example.dev',
        headers: { 'content-type': 'Application/JSON; charset=utf-8' },
        body,
      },
      { id: '5', method: 'GET', url: '/users/g8@example.dev?$select=id' },
    ]);
    expect(r.responses.map((x) => x.status)).toEqual([400, 400, 400, 204, 200]);
    expect(r.responses[0]!.body.error.message).toBe(GraphMessages.batchContentType);
    expect(ctx.app.store.users.getByUpn('g8@example.dev')?.displayName).toBe('Hdr');
  });

  it('a string body is a per-request 400', async () => {
    const r = await batch([
      { id: '1', method: 'POST', url: '/users', headers: JSON_HEADERS, body: 'not an object' },
      { id: '2', method: 'GET', url: '/users?$top=1' },
    ]);
    expect(r.status).toBe(200);
    expect(r.responses.map((x) => x.status)).toEqual([400, 200]);
  });

  it('each inner request checks its own authorization', async () => {
    const delegated = await delegatedToken(ctx, SEED_USER_ID, ['openid', 'User.Read']);
    const r = await batch(
      [
        { id: '1', method: 'GET', url: '/users?$top=1' },
        { id: '2', method: 'DELETE', url: `/users/${SEED_USER_ID}` },
      ],
      { bearer: delegated },
    );
    expect(r.status).toBe(200);
    expect(r.responses.map((x) => x.status)).toEqual([200, 403]);
    expect(r.responses[1]!.body.error.code).toBe('Authorization_RequestDenied');
    expect(ctx.app.store.users.getById(SEED_USER_ID)).toBeDefined();
  });

  it('inner errors carry innerError with the outer client-request-id', async () => {
    const id = '5f1e0a52-7a0c-4b0c-9a55-1d2e3f4a5b6c';
    const r = await batch([{ id: '1', method: 'GET', url: '/users/nobody@example.dev' }], {
      headers: { 'client-request-id': id },
    });
    expect(r.responses[0]!.body.error.innerError['client-request-id']).toBe(id);
  });
});

describe('step URLs', () => {
  it('rejects a /v1.0/ step URL with a hint about the SDK base URL (the 5-character quirk)', async () => {
    const r = await batch([
      { id: '1', method: 'DELETE', url: `/v1.0/users/${SEED_USER_ID}` },
      { id: '2', method: 'DELETE', url: `/graph/v1.0/users/${SEED_USER_ID}` },
      { id: '3', method: 'DELETE', url: `h/v1.0/users/${SEED_USER_ID}` },
    ]);
    expect(r.status).toBe(200);
    for (const x of r.responses) {
      expect(x.status).toBe(400);
      expect(x.body.error.message).toBe(GraphMessages.baseUrlHint);
    }
    expect(ctx.app.store.users.getById(SEED_USER_ID)).toBeDefined();
  });

  it('accepts a URL without a leading slash and rejects absolute URLs, nested batches and dot segments', async () => {
    const r = await batch([
      { id: '1', method: 'GET', url: 'users?$top=1' },
      { id: '2', method: 'GET', url: 'https://example.dev/users' },
      { id: '3', method: 'GET', url: '//example.dev/users' },
      { id: '4', method: 'POST', url: '/$batch', headers: JSON_HEADERS, body: { requests: [] } },
      { id: '5', method: 'GET', url: '/users/../groups' },
      { id: '6', method: 'GET', url: '/users/%2e%2e/groups' },
    ]);
    expect(r.responses.map((x) => x.status)).toEqual([200, 400, 400, 400, 400, 400]);
  });
});

describe('step URL parser tricks (M1)', () => {
  it('cannot escape /graph/v1.0 or nest a batch with backslashes or control characters', async () => {
    const urls = [
      '/users\\..\\..\\..\\admin/apps',
      '/users\\..\\$batch',
      '/.\t./admin/apps',
      '/users/..\r\n/admin/apps',
      '/users\n/../../admin/apps',
      '/users/%2e%2e/%2e%2e/admin/apps',
    ];
    const r = await batch(urls.map((url, i) => ({ id: String(i), method: 'GET', url })));
    expect(r.status).toBe(200);
    for (const x of r.responses) expect(x.status, x.id).toBe(400);
    // Nothing reached the admin API or a nested batch: no response is a 200 or a nested envelope.
    for (const x of r.responses) expect(x.body?.responses).toBeUndefined();
  });
});

describe('hosts', () => {
  it('/v1.0/$batch on the compat host and /graph/v1.0/$batch answer alike', async () => {
    for (const url of ['/v1.0/$batch', '/graph/v1.0/$batch']) {
      const r = await batch([{ id: '1', method: 'GET', url: '/users?$top=1' }], { url });
      expect(r.status, url).toBe(200);
      expect(r.responses[0]!.status, url).toBe(200);
    }
  });

  it('works on the dedicated graph host, and the inner requests stay on that host', async () => {
    await ctx.close();
    ctx = await bootWritesApp({
      origins: {
        login: 'https://login.entra.localhost:8443',
        portal: 'https://portal.entra.localhost:8443',
        graph: 'https://graph.entra.localhost:8443',
      },
    });
    token = await appOnlyToken(ctx.app);
    const host = 'graph.entra.localhost:8443';
    const r = await batch(
      [
        post('1', 'ghost', { userPrincipalName: 'ghost@example.dev' }),
        { id: '2', method: 'DELETE', url: '/users/ghost@example.dev' },
      ],
      { url: '/v1.0/$batch', headers: { host } },
    );
    expect(r.status).toBe(200);
    expect(r.responses.map((x) => x.status)).toEqual([201, 204]);
    // The compat host (localhost) keeps working next to it.
    const compat = await batch([{ id: '1', method: 'GET', url: '/users?$top=1' }], {
      url: '/v1.0/$batch',
      headers: { host: 'localhost:8443' },
    });
    expect(compat.responses[0]!.status).toBe(200);
  });
});

describe('Graph SDK consumer sequences', () => {
  const step = (id: string, login: string, overrides: Record<string, unknown> = {}) => ({
    id,
    method: 'POST',
    url: '/users',
    headers: {
      Authorization: 'Bearer ignored',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': '0',
    },
    body: userBody(login, overrides),
  });

  it('create batches: 25 rows in two posts with valid, duplicate and short-password rows', async () => {
    const guid = () => randomUUID();
    const first = Array.from({ length: 20 }, (_, i) => step(guid(), `bulk${i}`));
    // Row 3: a username that exists once the first batch ran is a conflict; row 4: short password.
    const second = [
      step(guid(), 'bulk20'),
      step(guid(), 'bulk0'),
      step(guid(), 'bulk22', { passwordProfile: { password: 'short' } }),
      step(guid(), 'bulk23'),
      step(guid(), 'bulk24'),
    ];
    const a = await batch(first);
    expect(a.responses.every((x) => x.status === 201)).toBe(true);
    const b = await batch(second);
    expect(b.responses.map((x) => x.status)).toEqual([201, 400, 400, 201, 201]);
    expect(
      b.responses[1]!.body.error.message.startsWith(
        'Another object with the same value for property',
      ),
    ).toBe(true);
    expect(b.responses[2]!.body.error.message).toBe(
      'The specified password does not comply with password complexity requirements. Please provide a different password.',
    );
    // Every response id is a GUID the consumer can parse; created ids are GUIDs too.
    for (const x of [...a.responses, ...b.responses]) expect(x.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.responses[0]!.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(ctx.app.store.users.count()).toBe(1 + 23);
  });

  it('delete batch: 204 for existing users, 404 for a missing one', async () => {
    const created = await batch([step('1', 'del1'), step('2', 'del2')]);
    const ids = created.responses.map((x) => x.body.id as string);
    const missing = randomUUID();
    const r = await batch(
      [...ids, missing].map((id, i) => ({ id: `d${i}`, method: 'DELETE', url: `/users/${id}` })),
    );
    expect(r.responses.map((x) => x.status)).toEqual([204, 204, 404]);
  });

  it('permanent erase: delete, then deletedItems; attempt 1 has no 404s', async () => {
    const created = await batch([step('1', 'erase1'), step('2', 'erase2')]);
    const ids = created.responses.map((x) => x.body.id as string);
    const del = await batch(
      ids.map((id, i) => ({ id: `d${i}`, method: 'DELETE', url: `/users/${id}` })),
    );
    expect(del.responses.map((x) => x.status)).toEqual([204, 204]);
    const purge = await batch(
      ids.map((id, i) => ({ id: `p${i}`, method: 'DELETE', url: `/directory/deletedItems/${id}` })),
    );
    expect(purge.responses.map((x) => x.status)).toEqual([204, 204]);
    expect(ctx.app.store.deletedItems.list('user')).toEqual([]);
  });

  it('permanent erase: an id purged before answers 404 on both calls (found nowhere)', async () => {
    const created = await batch([step('1', 'nowhere')]);
    const id = created.responses[0]!.body.id as string;
    await batch([{ id: 'd', method: 'DELETE', url: `/users/${id}` }]);
    ctx.app.store.deletedItems.remove(id);
    const deletePass = await batch([{ id: 'd', method: 'DELETE', url: `/users/${id}` }]);
    const purgePass = await batch([
      { id: 'p', method: 'DELETE', url: `/directory/deletedItems/${id}` },
    ]);
    expect(deletePass.responses[0]!.status).toBe(404);
    expect(purgePass.responses[0]!.status).toBe(404);
  });

  it('disable and revoke, as single calls or in a batch', async () => {
    const created = await batch([step('1', 'support')]);
    const id = created.responses[0]!.body.id as string;
    const r = await batch([
      {
        id: 'a',
        method: 'PATCH',
        url: `/users/${id}`,
        headers: JSON_HEADERS,
        body: { accountEnabled: false },
      },
      { id: 'b', method: 'POST', url: `/users/${id}/revokeSignInSessions` },
    ]);
    expect(r.responses.map((x) => x.status)).toEqual([204, 200]);
    expect(r.responses[1]!.body.value).toBe(true);
    expect(ctx.app.store.users.getById(id)?.accountEnabled).toBe(false);
  });
});
