import type { FastifyReply, FastifyRequest } from 'fastify';
import { extractBearer } from '../identity/bearer.js';
import type { AccessTokenClaims } from '../tokens/claims.js';
import { sendGraphError } from './errors.js';
import type { GraphDeps } from './handlers.js';

/**
 * Delegated scopes that allow writing users (P: the real Graph accepts more combinations). An
 * app-only token carries no `oid` and is always allowed to write (the emulator issues no roles).
 */
export const DELEGATED_WRITE_SCOPES: readonly string[] = [
  'User.ReadWrite.All',
  'Directory.ReadWrite.All',
  'Directory.AccessAsUser.All',
];

/**
 * Validate the request's Bearer token for the Graph audience. On success returns the decoded
 * claims; on any failure it sends a `401 InvalidAuthenticationToken` and returns `undefined`.
 */
export async function authenticateGraph(
  deps: Pick<GraphDeps, 'tokenService' | 'config'>,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<AccessTokenClaims | undefined> {
  const bearer = extractBearer(request.headers.authorization);
  const result = bearer
    ? await deps.tokenService.validateAccessToken(bearer, { audience: deps.config.graphResourceId })
    : undefined;
  if (!result?.valid) {
    sendGraphError(
      request,
      reply,
      401,
      'InvalidAuthenticationToken',
      'Access token is empty or invalid.',
    );
    return undefined;
  }
  return result.claims;
}

/** Whether the token may write users: app-only (no `oid`), or delegated with a write scope. */
export function canWriteUsers(claims: Pick<AccessTokenClaims, 'oid' | 'scp'>): boolean {
  if (claims.oid == null || claims.oid === '') return true;
  const granted = (claims.scp ?? '').split(' ').filter((s) => s !== '');
  const allowed = DELEGATED_WRITE_SCOPES.map((s) => s.toLowerCase());
  return granted.some((s) => allowed.includes(s.toLowerCase()));
}
