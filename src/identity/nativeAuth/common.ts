import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { User, UserIdentity } from '../../store/types.js';
import { field, type Body } from '../clientAuth.js';
import { primaryLanguageTag, type OtpRequestType } from '../codeDelivery.js';
import { generateCode } from '../selfService.js';
import { correlationId } from '../token.js';
import type { NativeAuthContext } from './context.js';
import {
  codeMatches,
  isChallengeType,
  type ChallengeType,
  type ContinuationState,
} from './continuationToken.js';
import {
  codeSendFailed,
  expiredContinuation,
  invalidContinuation,
  missingParam,
  missingRedirect,
  sendNativeError,
  unsupportedChallengeType,
  type NativeErrorPreset,
} from './errors.js';

/** Pieces shared by the native sign-in, sign-up and password-reset handlers. */

// provisional: replace from golden fixtures
export const NATIVE_CODE_LENGTH = 8;
// provisional: replace from golden fixtures
export const RESEND_INTERVAL_SECONDS = 300;

/**
 * The challenge types a client offers (whitespace separated). An unknown value is an error (checked
 * first), and so is a list without `redirect`.
 */
export function checkChallengeTypes(
  raw: string,
): { offered: Set<ChallengeType> } | { failure: NativeErrorPreset } {
  const offered = new Set<ChallengeType>();
  for (const type of raw.split(/\s+/).filter((t) => t !== '')) {
    if (!isChallengeType(type)) return { failure: unsupportedChallengeType() };
    offered.add(type);
  }
  if (!offered.has('redirect')) return { failure: missingRedirect() };
  return { offered };
}

/** A fresh id for a new sign-in, sign-up or reset attempt (`flowId` of its tokens). */
export function newFlowId(): string {
  return randomUUID();
}

/**
 * Whether `submitted` is the code recorded in `state` and the newest one of its flow (a resend
 * invalidated the earlier ones).
 */
export function codeIsCurrent(
  ctx: NativeAuthContext,
  state: ContinuationState,
  submitted: string,
): boolean {
  return (
    codeMatches(state, submitted) && ctx.latestCodes.isLatest(state.flowId, state.codeHash ?? '')
  );
}

/** Where a one-time code is sent: `mail`, else an e-mail sign-in identity, else a UPN with `@`. */
export function deliveryAddress(user: User, identities: UserIdentity[]): string | null {
  if (user.mail) return user.mail;
  const identity = identities.find((i) => i.signInType === 'emailAddress' && i.issuerAssignedId);
  if (identity) return identity.issuerAssignedId;
  return user.userPrincipalName.includes('@') ? user.userPrincipalName : null;
}

/**
 * Mask the domain: the TLD (after the last dot) is kept; in the part before it, counting only
 * non-dot characters (dots stay), the first two are kept and then the pattern mask, mask, keep
 * repeats. `contoso.com` → `co**o**.com`; a domain without a dot is masked as a whole.
 */
function maskDomain(domain: string): string {
  const dot = domain.lastIndexOf('.');
  const head = dot === -1 ? domain : domain.slice(0, dot);
  const tld = dot === -1 ? '' : domain.slice(dot);
  let position = 0;
  let masked = '';
  for (const ch of head) {
    if (ch === '.') {
      masked += ch;
      continue;
    }
    masked += position < 2 || (position - 2) % 3 === 2 ? ch : '*';
    position += 1;
  }
  return `${masked}${tld}`;
}

/**
 * `alice@contoso.com` → `a***e@co**o**.com`; a local part of up to 2 characters → `a***@…`.
 * The local part keeps its first and last character; the domain is masked by {@link maskDomain}.
 */
// provisional: replace from golden fixtures (the masking rule is a guess)
export function maskEmailLabel(email: string): string {
  const at = email.lastIndexOf('@');
  const local = at === -1 ? email : email.slice(0, at);
  const domain = at === -1 ? '' : `@${maskDomain(email.slice(at + 1))}`;
  const masked =
    local.length <= 2 ? `${local.slice(0, 1)}***` : `${local[0]}***${local[local.length - 1]}`;
  return `${masked}${domain}`;
}

export function fail(
  request: FastifyRequest,
  reply: FastifyReply,
  preset: NativeErrorPreset,
): void {
  sendNativeError(reply, preset, correlationId(request));
}

export function sendJson(reply: FastifyReply, body: unknown): void {
  void reply
    .code(200)
    .header('cache-control', 'no-store')
    .header('pragma', 'no-cache')
    .type('application/json')
    .send(body);
}

/** The answer that sends the client to the browser-based flow. */
export function sendRedirect(reply: FastifyReply, reason?: string): void {
  sendJson(reply, {
    challenge_type: 'redirect',
    ...(reason !== undefined ? { redirect_reason: reason } : {}),
  });
}

export function bodyOf(request: FastifyRequest): Body {
  return (request.body ?? {}) as Body;
}

/**
 * The request's `challenge_type` list, or send the matching error: the list is required, may hold
 * only known types and must include `redirect`.
 */
export function readOfferedChallengeTypes(
  request: FastifyRequest,
  reply: FastifyReply,
  body: Body,
): Set<ChallengeType> | undefined {
  const challengeTypes = field(body, 'challenge_type');
  if (!challengeTypes) {
    fail(request, reply, missingParam('challenge_type'));
    return undefined;
  }
  const checked = checkChallengeTypes(challengeTypes);
  if ('failure' in checked) {
    fail(request, reply, checked.failure);
    return undefined;
  }
  return checked.offered;
}

/**
 * Open the request's continuation token for `clientId`, or send the matching error;
 * `invalidError` is the OAuth error an unreadable token gets on this endpoint.
 */
export function openToken(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
  body: Body,
  clientId: string,
  invalidError: 'invalid_grant' | 'invalid_request',
): ContinuationState | undefined {
  const token = field(body, 'continuation_token');
  if (!token) {
    fail(request, reply, missingParam('continuation_token'));
    return undefined;
  }
  const opened = ctx.tokens.open(token, clientId);
  if (!opened.ok) {
    fail(
      request,
      reply,
      opened.reason === 'expired' ? expiredContinuation() : invalidContinuation(invalidError),
    );
    return undefined;
  }
  return opened.state;
}

/** The user a request names: sign-in name (UPN or identity), then e-mail. */
export function findUserByName(ctx: NativeAuthContext, name: string): User | undefined {
  return ctx.store.users.findBySignInName(name) ?? ctx.store.users.findByEmail(name);
}

/**
 * Generate a one-time code and deliver it to `to`. Returns the code, or sends `codeSendFailed` and
 * returns `undefined` when it was not delivered.
 */
export async function sendOobCode(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
  opts: { requestType: OtpRequestType; to: string; clientId: string },
): Promise<string | undefined> {
  const code = generateCode(NATIVE_CODE_LENGTH);
  const locale = primaryLanguageTag(request.headers['accept-language']);
  const delivery = await ctx.codeDelivery.deliverCode({
    requestType: opts.requestType,
    channel: 'email',
    to: opts.to,
    code,
    clientId: opts.clientId,
    surface: 'native',
    ...(locale !== undefined ? { locale } : {}),
    correlationId: correlationId(request),
    clientIp: request.ip,
  });
  if (!delivery.delivered) {
    fail(request, reply, codeSendFailed(delivery.errorCode));
    return undefined;
  }
  return code;
}

/** The `/challenge` answer that asks the client for the one-time code sent to `address`. */
export function oobChallengeBody(token: string, address: string): Record<string, unknown> {
  return {
    continuation_token: token,
    challenge_type: 'oob',
    binding_method: 'prompt',
    challenge_target_label: maskEmailLabel(address),
    challenge_channel: 'email',
    code_length: NATIVE_CODE_LENGTH,
    interval: RESEND_INTERVAL_SECONDS,
  };
}
