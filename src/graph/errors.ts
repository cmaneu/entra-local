import { randomUUID } from 'node:crypto';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Microsoft Graph error bodies. Every Graph error carries `innerError` with a timestamp and the
 * request ids, which the Graph SDKs parse (`date` must read as a `DateTimeOffset`).
 */
export interface GraphInnerError {
  date: string;
  'request-id': string;
  'client-request-id': string;
}

export interface GraphErrorBody {
  error: { code: string; message: string; innerError: GraphInnerError };
}

/**
 * Error messages. Only `conflict` (its prefix) and `passwordComplexity` are load-bearing: Graph
 * consumers compare them as strings. Entries marked `P` are provisional and should be replaced
 * from golden fixtures recorded against a real tenant.
 */
export const GraphMessages = {
  // The prefix "Another object with the same value for property" is exact.
  conflict: (property: 'userPrincipalName' | 'identities' | 'proxyAddresses'): string =>
    `Another object with the same value for property ${property} already exists.`,
  // Exact.
  passwordComplexity:
    'The specified password does not comply with password complexity requirements. Please provide a different password.',
  // P
  notFound: (id: string): string =>
    `Resource '${id}' does not exist or one of its queried reference-property objects are not present.`,
  // P
  unknownProperty: (key: string): string =>
    `Property '${key}' does not exist as a declared property or extension property.`,
  // P
  invalidValue: (key: string): string =>
    `Invalid value specified for property '${key}' of resource 'User'.`,
  // P
  requiredValue: (key: string): string =>
    `A value is required for property '${key}' of resource 'User'.`,
  // P
  mailCannotBeNull: "Property 'mail' cannot be null or empty.",
  // P
  emptyPayload: 'Empty Payload. JSON content expected.',
  insufficientPrivileges: 'Insufficient privileges to complete the operation.',
  // P
  batchContentType:
    "A 'Content-Type: application/json' header is required for a request with a body.",
  // P
  invalidBatch: 'Invalid batch payload format.',
  // P
  batchLimit: 'The number of requests in the batch exceeds the limit of 20.',
  // P
  failedDependency: 'Request failed due to a failed dependency.',
  baseUrlHint:
    "entra-local: the request URL contains '/v1.0/'. Set the Graph SDK base URL to <origin>/v1.0 (the SDK drops the first 5 characters of the path).",
} as const;

/** `YYYY-MM-DDTHH:mm:ss` in UTC (matches Entra; parses as a `DateTimeOffset` in Kiota). */
function graphDate(now: Date): string {
  return now.toISOString().slice(0, 19);
}

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === undefined || value === '' ? undefined : value;
}

/** Build a Graph error body; `client-request-id` echoes the request header, else equals `request-id`. */
export function graphErrorBody(
  request: FastifyRequest,
  code: string,
  message: string,
): GraphErrorBody {
  const requestId = randomUUID();
  return {
    error: {
      code,
      message,
      innerError: {
        date: graphDate(new Date()),
        'request-id': requestId,
        'client-request-id': headerValue(request, 'client-request-id') ?? requestId,
      },
    },
  };
}

/** Send a Graph-shaped error. `401` additionally emits the RFC 6750 `WWW-Authenticate` header. */
export function sendGraphError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): void {
  if (status === 401) {
    void reply.header('www-authenticate', 'Bearer error="invalid_token"');
  }
  void reply
    .code(status)
    .type('application/json')
    .send(graphErrorBody(request, code, message));
}

/**
 * Error handler for the Graph writes context: Fastify errors below 500 (invalid JSON, wrong media
 * type, body too large) become `BadRequest` (P); anything else is a generic `UnknownError`.
 */
export function graphErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const status = error.statusCode ?? (error.validation ? 400 : 500);
  if (status >= 500) {
    request.log.error({ err: error }, 'Unhandled error');
    sendGraphError(request, reply, 500, 'UnknownError', 'Internal server error.');
    return;
  }
  request.log.warn({ err: error }, 'Request error');
  sendGraphError(request, reply, status, 'BadRequest', error.message);
}
