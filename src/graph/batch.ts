import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import { authenticateGraph } from './auth.js';
import { GraphMessages, graphErrorBody, sendGraphError } from './errors.js';
import type { GraphDeps } from './handlers.js';
import { fail, isObject, ok, type WriteResult } from './userWrites.js';

/**
 * Microsoft Graph JSON batching (`POST /v1.0/$batch`). The batch itself only authenticates; each
 * inner request is replayed through the application (`inject`) and checks its own authorization.
 * Requests run sequentially, in order, against the same host as the batch.
 */

export const MAX_BATCH_REQUESTS = 20;

const GRAPH_PREFIX = '/graph/v1.0';

export type BatchMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
const BATCH_METHODS: readonly BatchMethod[] = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

export interface BatchRequestItem {
  id: string;
  method: BatchMethod;
  url: string;
  /** Request headers sent by the client: ignored (the outer request's are used). */
  headers?: unknown;
  body?: unknown;
  dependsOn?: string[];
}

export interface BatchResponseItem {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function badBatch<T = never>(message: string): WriteResult<T> {
  return fail(400, 'BadRequest', message);
}

/**
 * Validate the batch envelope: 1 to {@link MAX_BATCH_REQUESTS} requests with non-empty string ids
 * that are unique case-insensitively, a supported method and a url, and `dependsOn` naming ids of
 * the batch (earlier or later) without cycles.
 */
export function parseBatchEnvelope(body: unknown): WriteResult<BatchRequestItem[]> {
  if (!isObject(body)) return badBatch(GraphMessages.invalidBatch);
  const requests = body['requests'];
  if (!Array.isArray(requests) || requests.length === 0) {
    return badBatch(GraphMessages.invalidBatch);
  }
  if (requests.length > MAX_BATCH_REQUESTS) return badBatch(GraphMessages.batchLimit);

  const items: BatchRequestItem[] = [];
  const seen = new Set<string>();
  for (const r of requests as unknown[]) {
    if (!isObject(r)) return badBatch(GraphMessages.invalidBatch);
    if (typeof r['id'] !== 'string' || r['id'] === '' || seen.has(r['id'].toLowerCase())) {
      return badBatch(GraphMessages.invalidBatch);
    }
    if (typeof r['method'] !== 'string' || typeof r['url'] !== 'string' || r['url'] === '') {
      return badBatch(GraphMessages.invalidBatch);
    }
    const method = r['method'].toUpperCase() as BatchMethod;
    if (!BATCH_METHODS.includes(method)) return badBatch(GraphMessages.invalidBatch);

    let dependsOn: string[] | undefined;
    if (r['dependsOn'] !== undefined) {
      const deps = r['dependsOn'];
      if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string')) {
        return badBatch(GraphMessages.invalidBatch);
      }
      dependsOn = deps as string[];
    }
    seen.add(r['id'].toLowerCase());
    items.push({
      id: r['id'],
      method,
      url: r['url'],
      ...(r['headers'] !== undefined ? { headers: r['headers'] } : {}),
      ...(r['body'] !== undefined ? { body: r['body'] } : {}),
      ...(dependsOn !== undefined ? { dependsOn } : {}),
    });
  }
  // dependsOn may name any id of the batch, but not an unknown one.
  for (const item of items) {
    if (item.dependsOn?.some((d) => !seen.has(d.toLowerCase()))) {
      return badBatch(GraphMessages.invalidBatch);
    }
  }
  return executionOrder(items).ok ? ok(items) : badBatch(GraphMessages.invalidBatch);
}

/**
 * The order the requests run in: dependencies first, otherwise the order of the batch. A cycle
 * (including a request depending on itself) is a failure.
 */
export function executionOrder(
  items: readonly BatchRequestItem[],
): WriteResult<BatchRequestItem[]> {
  const byId = new Map(items.map((i) => [i.id.toLowerCase(), i]));
  const done = new Set<string>();
  const order: BatchRequestItem[] = [];
  while (order.length < items.length) {
    const next = items.find(
      (i) =>
        !done.has(i.id.toLowerCase()) &&
        (i.dependsOn ?? []).every((d) =>
          done.has(byId.get(d.toLowerCase())?.id.toLowerCase() ?? ''),
        ),
    );
    if (next === undefined) return badBatch(GraphMessages.invalidBatch);
    done.add(next.id.toLowerCase());
    order.push(next);
  }
  return ok(order);
}

/**
 * Map a batch step URL onto the registered Graph path (`/graph/v1.0<path>`). The URL must be
 * relative to the Graph base (leading `/` optional) and must not contain `/v1.0/` (a base URL set
 * to `<origin>/graph/v1.0` makes the .NET SDK drop the first five characters of the path), a
 * nested `$batch`, or dot segments.
 */
export function innerGraphPath(url: string): WriteResult<string> {
  // The router's URL parser maps '\\' to '/' and strips tab, CR and LF before it resolves dot
  // segments, so none of them may reach it.
  for (const ch of url) {
    const code = ch.charCodeAt(0);
    if (ch === '\\' || code <= 0x1f || code === 0x7f) return badBatch(GraphMessages.invalidBatch);
  }
  if (url.startsWith('//') || (!url.startsWith('/') && /^[a-z][a-z0-9+.-]*:/i.test(url))) {
    return badBatch(GraphMessages.invalidBatch);
  }
  const relative = url.startsWith('/') ? url : `/${url}`;
  const queryAt = relative.indexOf('?');
  const rawPath = queryAt === -1 ? relative : relative.slice(0, queryAt);

  // Reject dot segments as written (also percent-encoded) rather than resolving them.
  for (const segment of rawPath.split('/')) {
    const decoded = decodeSegment(segment);
    if (decoded === undefined || decoded === '.' || decoded === '..') {
      return badBatch(GraphMessages.invalidBatch);
    }
  }

  // Normalise exactly like the router will, and require the result to stay under /graph/v1.0.
  let normalized: URL;
  try {
    normalized = new URL(`${GRAPH_PREFIX}${relative}`, 'http://x');
  } catch {
    return badBatch(GraphMessages.invalidBatch);
  }
  if (normalized.origin !== 'http://x' || !normalized.pathname.startsWith(`${GRAPH_PREFIX}/`)) {
    return badBatch(GraphMessages.invalidBatch);
  }
  const rest = normalized.pathname.slice(GRAPH_PREFIX.length);
  const segments = rest.split('/').slice(1).map(decodeSegment);
  if (segments.some((seg) => seg === undefined)) return badBatch(GraphMessages.invalidBatch);
  const names = segments as string[];
  if (names.some((seg) => seg.toLowerCase() === 'v1.0')) return badBatch(GraphMessages.baseUrlHint);
  if (
    names.some((seg) => seg.toLowerCase() === '$batch' || seg.includes('/') || seg.includes('\\'))
  ) {
    return badBatch(GraphMessages.invalidBatch);
  }
  return ok(`${normalized.pathname}${normalized.search}`);
}

/** Percent-decoded path segment, or `undefined` when it is not valid percent-encoding. */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** Whether the step's own `headers` carry `Content-Type: application/json` (name and value case-insensitive). */
function hasJsonContentType(headers: unknown): boolean {
  if (!isObject(headers)) return false;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'content-type') {
      return typeof value === 'string' && /^application\/json\s*(;|$)/i.test(value.trim());
    }
  }
  return false;
}

/** The outer request's headers that every step inherits: `authorization`, `host`, `client-request-id`. */
function forwardedHeaders(request: FastifyRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'host', 'client-request-id']) {
    const raw = request.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined) headers[name] = value;
  }
  return headers;
}

/** A step's response body as JSON; `undefined` when it is empty or not JSON. */
function parseStepBody(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Build the `POST /v1.0/$batch` handler; inner requests are replayed on `root` (captured at registration). */
export function createBatchHandler(
  root: FastifyInstance,
  deps: Pick<GraphDeps, 'tokenService' | 'config'>,
): RouteHandlerMethod {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!(await authenticateGraph(deps, request, reply))) return;
    const envelope = parseBatchEnvelope(request.body);
    if (!envelope.ok) {
      const f = envelope.failure;
      sendGraphError(request, reply, f.status, f.code, f.message);
      return;
    }

    const failed = (
      id: string,
      status: number,
      code: string,
      message: string,
    ): BatchResponseItem => ({
      id,
      status,
      headers: { 'Content-Type': 'application/json' },
      body: graphErrorBody(request, code, message),
    });

    const statuses = new Map<string, number>();
    const results = new Map<string, BatchResponseItem>();
    const record = (item: BatchResponseItem): void => {
      statuses.set(item.id.toLowerCase(), item.status);
      results.set(item.id, item);
    };

    const inherited = forwardedHeaders(request);
    const order = executionOrder(envelope.value);
    if (!order.ok) {
      sendGraphError(request, reply, 400, 'BadRequest', GraphMessages.invalidBatch);
      return;
    }
    for (const item of order.value) {
      if (item.dependsOn?.some((dep) => (statuses.get(dep.toLowerCase()) ?? 0) >= 300)) {
        record(failed(item.id, 424, 'FailedDependency', GraphMessages.failedDependency));
        continue;
      }
      const path = innerGraphPath(item.url);
      if (!path.ok) {
        record(failed(item.id, path.failure.status, path.failure.code, path.failure.message));
        continue;
      }
      const hasBody = item.body !== undefined && item.body !== null;
      if (hasBody && typeof item.body !== 'object') {
        record(failed(item.id, 400, 'BadRequest', GraphMessages.invalidBatch));
        continue;
      }
      if (hasBody && !hasJsonContentType(item.headers)) {
        record(failed(item.id, 400, 'BadRequest', GraphMessages.batchContentType));
        continue;
      }

      try {
        const res = await root.inject({
          method: item.method,
          url: path.value,
          headers: hasBody ? { ...inherited, 'content-type': 'application/json' } : inherited,
          ...(hasBody ? { payload: JSON.stringify(item.body) } : {}),
        });
        const body = parseStepBody(res.body);
        record({
          id: item.id,
          status: res.statusCode,
          ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
        });
      } catch (err) {
        request.log.error({ err }, 'Batch step failed');
        record(failed(item.id, 500, 'UnknownError', 'Internal server error.'));
      }
    }

    // Responses keep the order of the requests, whatever the execution order was.
    const responses = envelope.value.map((i) => results.get(i.id) as BatchResponseItem);
    void reply.code(200).type('application/json').send({ responses });
  };
}
