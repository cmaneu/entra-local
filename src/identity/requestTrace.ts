import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The per-request trace id Entra reports twice: as `trace_id` (and the `Trace ID:` line of
 * `error_description`) in an error body and as the `x-ms-request-id` response header.
 */

const traceIds = new WeakMap<FastifyRequest, string>();

/** A client-sent `client-request-id` echoed back: 1-256 printable ASCII characters, no spaces. */
const ECHOABLE_CLIENT_REQUEST_ID = /^[\x21-\x7e]{1,256}$/;

/** One trace id per request: lazy randomUUID cached in a WeakMap<FastifyRequest, string>. */
export function requestTraceId(request: FastifyRequest): string {
  let id = traceIds.get(request);
  if (id === undefined) {
    id = randomUUID();
    traceIds.set(request, id);
  }
  return id;
}

/**
 * Route-level onSend hook: sets `x-ms-request-id: requestTraceId(request)`; echoes
 * `client-request-id` when the request sent one of 1-256 printable ASCII characters without spaces
 * (avoids header-value exceptions).
 */
export function entraTraceHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
  done: (err: Error | null, payload?: unknown) => void,
): void {
  void reply.header('x-ms-request-id', requestTraceId(request));
  const clientRequestId = request.headers['client-request-id'];
  if (typeof clientRequestId === 'string' && ECHOABLE_CLIENT_REQUEST_ID.test(clientRequestId)) {
    void reply.header('client-request-id', clientRequestId);
  }
  done(null, payload);
}
