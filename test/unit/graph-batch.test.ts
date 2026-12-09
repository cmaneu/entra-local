import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  executionOrder,
  innerGraphPath,
  parseBatchEnvelope,
  type BatchRequestItem,
} from '../../src/graph/batch.js';
import { graphErrorBody, GraphMessages } from '../../src/graph/errors.js';

function fakeRequest(headers: Record<string, string | string[] | undefined> = {}): FastifyRequest {
  return { headers } as unknown as FastifyRequest;
}

describe('graphErrorBody', () => {
  it('carries code, message and innerError with date and request ids', () => {
    const body = graphErrorBody(fakeRequest(), 'Request_BadRequest', 'nope');
    expect(body.error.code).toBe('Request_BadRequest');
    expect(body.error.message).toBe('nope');
    const inner = body.error.innerError;
    expect(inner.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(inner['request-id']).toMatch(/^[0-9a-f-]{36}$/);
    // Without a client header the client id equals the request id.
    expect(inner['client-request-id']).toBe(inner['request-id']);
  });

  it('echoes a client-request-id header and issues a fresh request-id each time', () => {
    const id = '5f1e0a52-7a0c-4b0c-9a55-1d2e3f4a5b6c';
    const a = graphErrorBody(fakeRequest({ 'client-request-id': id }), 'X', 'm');
    const b = graphErrorBody(fakeRequest({ 'client-request-id': id }), 'X', 'm');
    expect(a.error.innerError['client-request-id']).toBe(id);
    expect(a.error.innerError['request-id']).not.toBe(b.error.innerError['request-id']);
  });
});

describe('GraphMessages (strings Graph consumers compare)', () => {
  it('keeps the conflict prefix and the complexity message exact', () => {
    for (const p of ['userPrincipalName', 'identities', 'proxyAddresses'] as const) {
      expect(
        GraphMessages.conflict(p).startsWith('Another object with the same value for property'),
      ).toBe(true);
    }
    expect(GraphMessages.passwordComplexity).toBe(
      'The specified password does not comply with password complexity requirements. Please provide a different password.',
    );
  });
});

describe('parseBatchEnvelope', () => {
  const get = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    method: 'get',
    url: '/users',
    ...extra,
  });

  it('accepts 1..20 requests and upper-cases the method', () => {
    const r = parseBatchEnvelope({ requests: [get('a')] });
    expect(r.ok && r.value[0]!.method).toBe('GET');
    expect(
      parseBatchEnvelope({ requests: Array.from({ length: 20 }, (_, i) => get(`r${i}`)) }).ok,
    ).toBe(true);
    const over = parseBatchEnvelope({
      requests: Array.from({ length: 21 }, (_, i) => get(`r${i}`)),
    });
    expect(!over.ok && over.failure.message).toBe(GraphMessages.batchLimit);
  });

  it('rejects bad shapes, case-insensitive duplicate ids, unknown dependencies and cycles', () => {
    for (const body of [null, [], {}, { requests: [] }, { requests: [get('a'), get('A')] }]) {
      expect(parseBatchEnvelope(body).ok).toBe(false);
    }
    expect(parseBatchEnvelope({ requests: [get('a', { dependsOn: ['x'] })] }).ok).toBe(false);
    expect(parseBatchEnvelope({ requests: [get('a', { dependsOn: ['a'] })] }).ok).toBe(false);
    const cycle = { requests: [get('a', { dependsOn: ['b'] }), get('b', { dependsOn: ['a'] })] };
    expect(parseBatchEnvelope(cycle).ok).toBe(false);
  });

  it('allows forward dependencies and matches dependsOn ids case-insensitively', () => {
    const r = parseBatchEnvelope({
      requests: [get('a', { dependsOn: ['B'] }), get('b')],
    });
    expect(r.ok).toBe(true);
  });
});

describe('executionOrder', () => {
  it('keeps the batch order, moving dependencies first', () => {
    const item = (id: string, dependsOn?: string[]): BatchRequestItem => ({
      id,
      method: 'GET',
      url: '/x',
      ...(dependsOn ? { dependsOn } : {}),
    });
    const r = executionOrder([item('1', ['3']), item('2'), item('3', ['2'])]);
    expect(r.ok && r.value.map((i) => i.id)).toEqual(['2', '3', '1']);
    expect(executionOrder([item('1'), item('2'), item('3')]).ok).toBe(true);
    expect(executionOrder([item('1', ['2']), item('2', ['1'])]).ok).toBe(false);
  });
});

describe('innerGraphPath', () => {
  const path = (url: string): string => {
    const r = innerGraphPath(url);
    if (!r.ok) throw new Error(r.failure.message);
    return r.value;
  };

  it('maps relative URLs onto /graph/v1.0, with or without a leading slash, keeping the query', () => {
    expect(path('/users')).toBe('/graph/v1.0/users');
    expect(path('users/abc?$select=id')).toBe('/graph/v1.0/users/abc?$select=id');
    expect(path('/directory/deletedItems/x')).toBe('/graph/v1.0/directory/deletedItems/x');
  });

  it('rejects /v1.0/ with the base URL hint', () => {
    for (const url of ['/v1.0/users', 'h/v1.0/users', '/graph/V1.0/users', '/v1.0']) {
      const r = innerGraphPath(url);
      expect(!r.ok && r.failure.message, url).toBe(GraphMessages.baseUrlHint);
    }
  });

  it('rejects absolute URLs, nested batches and dot segments', () => {
    for (const url of [
      'https://example.dev/users',
      '//example.dev/users',
      '/$batch',
      '/$BATCH',
      '/users/./x',
      '/users/../x',
      '/users/%2E%2E/x',
      '/users/%zz',
    ]) {
      expect(innerGraphPath(url).ok, url).toBe(false);
    }
  });
});

describe('innerGraphPath: URL parser tricks (M1)', () => {
  it('rejects backslashes, control characters and DEL', () => {
    const urls = [
      '/users\\..\\..\\..\\admin/apps',
      '/users\\..\\$batch',
      '\\users',
      '/users/a\\b',
      '/users\t/x',
      '/.\t./admin',
      '/users/..\r\n/admin',
      '/users\u0000',
      '/users\u007f',
      '/us\ters',
    ];
    for (const url of urls) expect(innerGraphPath(url).ok, JSON.stringify(url)).toBe(false);
  });

  it('rejects encoded separators and encoded dot, $batch and v1.0 segments', () => {
    for (const url of [
      '/users%2f..%2fadmin',
      '/users%5c..%5cadmin',
      '/%2e%2e/admin',
      '/%24batch',
    ]) {
      expect(innerGraphPath(url).ok, url).toBe(false);
    }
    const hint = innerGraphPath('/%76%31.0/users');
    expect(!hint.ok && hint.failure.message).toBe(GraphMessages.baseUrlHint);
  });

  it('returns the normalised path, which always stays under /graph/v1.0/', () => {
    const r = innerGraphPath('users//abc?$select=id');
    expect(r.ok && r.value.startsWith('/graph/v1.0/')).toBe(true);
    expect(r.ok && r.value.endsWith('?$select=id')).toBe(true);
  });
});
