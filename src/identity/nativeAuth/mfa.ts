import type { FastifyReply, FastifyRequest } from 'fastify';
import type { User } from '../../store/types.js';
import { field, type Body } from '../clientAuth.js';
import { enrolledMfaMethods, mfaPolicyFor, type MfaEnrolledMethod } from '../mfa.js';
import {
  bodyOf,
  fail,
  maskEmailLabel,
  oobChallengeBody,
  openToken,
  sendJson,
  sendOobCode,
  sendRedirect,
} from './common.js';
import { resolveNativeClient, type NativeAuthContext } from './context.js';
import { hashNativeCode, inSteps, type SignInState } from './continuationToken.js';
import {
  mfaRequired,
  mfaWebFallback,
  unknownMfaMethod,
  unsupportedCapability,
  userGone,
  wrongStep,
  type NativeErrorPreset,
} from './errors.js';

/**
 * Native-authentication MFA (Entra External ID, external tenants): after a correct password the
 * `/token` call answers `invalid_grant` / `mfa_required`; the client lists the user's strong methods
 * at `/introspect`, sends the code with `/challenge` (and the method `id`) and redeems it with
 * `grant_type=mfa_oob`. Only the e-mail one-time passcode is emulated, and registering a strong method
 * (`registration_required`, `/register/v1.0/*`) is not. MFA applies only to the `password` method
 * (the Learn pages say `mfa_required` occurs only when the primary method is e-mail with password).
 * Enforced per app: see `mfaPolicyFor`.
 */

export const CAPABILITIES = ['mfa_required', 'registration_required'] as const;

/**
 * The request's `capabilities` list (space separated, optional). An unknown value is
 * `invalid_request`: the error is sent and `undefined` returned.
 */
export function readCapabilities(
  request: FastifyRequest,
  reply: FastifyReply,
  body: Body,
): string[] | undefined {
  const raw = field(body, 'capabilities');
  const values = raw ? raw.split(/\s+/).filter((c) => c !== '') : [];
  if (!values.every((c) => (CAPABILITIES as readonly string[]).includes(c))) {
    fail(request, reply, unsupportedCapability());
    return undefined;
  }
  return [...new Set(values)];
}

/** Why the client cannot be served inline, or `null` when it can (or MFA does not apply). */
export function mfaRedirectReason(
  ctx: NativeAuthContext,
  user: User,
  clientId: string,
  capabilities: readonly string[],
): string | null {
  const policy = mfaPolicyFor(ctx.config, clientId);
  if (!policy) return null;
  if (enrolledMfaMethods(ctx.store, user, policy).length === 0) {
    return 'The user has no registered strong authentication method and registration is not supported';
  }
  return capabilities.includes('mfa_required') ? null : 'Client is missing mfa_required capability';
}

/**
 * What stands between a right password and the tokens when MFA applies, or `null` when it does not.
 * Fails closed: a token whose sign-in did not advertise `mfa_required` (or whose user has no method)
 * never gets tokens from the password alone; `initiate` normally sends such a client to the web
 * fallback first, this is the same answer at `/token`.
 */
export function mfaRequiredAfterPassword(
  ctx: NativeAuthContext,
  user: User,
  state: SignInState,
): NativeErrorPreset | null {
  const reason = mfaRedirectReason(ctx, user, state.clientId, state.capabilities ?? []);
  if (reason !== null) return mfaWebFallback(reason);
  if (!mfaPolicyFor(ctx.config, state.clientId)) return null;
  return mfaRequired(ctx.tokens.issue({ ...state, step: 'mfa', userId: user.id }));
}

function methodsOf(ctx: NativeAuthContext, user: User, clientId: string): MfaEnrolledMethod[] {
  const policy = mfaPolicyFor(ctx.config, clientId);
  return policy ? enrolledMfaMethods(ctx.store, user, policy) : [];
}

/** `POST /oauth2/v2.0/introspect`: the strong authentication methods the user can complete MFA with. */
export async function handleIntrospect(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);
  const state = openToken(ctx, request, reply, body, client.app.appId, 'invalid_request');
  if (!state) return;
  if (!inSteps<SignInState>(state, 'signin', ['mfa', 'mfa_oob'])) {
    return fail(request, reply, wrongStep());
  }
  const user = ctx.store.users.getById(state.userId);
  if (!user) return fail(request, reply, userGone());
  const methods = methodsOf(ctx, user, client.app.appId);
  sendJson(reply, {
    continuation_token: ctx.tokens.issue({ ...state, step: 'mfa' }),
    methods: methods.map((m) => ({
      id: m.id,
      challenge_type: 'oob',
      challenge_channel: m.method,
      login_hint: maskEmailLabel(m.address),
    })),
  });
}

/**
 * The `/challenge` of an MFA sign-in (token at step `mfa` or `mfa_oob`): sends the code to the method
 * named by `id` (the only method when `id` is absent) and answers the oob body. Calling it again
 * resends and invalidates the earlier code.
 */
export async function handleMfaChallenge(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
  state: SignInState,
  body: Body,
): Promise<void> {
  const user = ctx.store.users.getById(state.userId);
  if (!user) return fail(request, reply, userGone());
  const methods = methodsOf(ctx, user, state.clientId);
  const id = field(body, 'id');
  const method = id ? methods.find((m) => m.id === id) : methods[0];
  if (!method) {
    return methods.length === 0 ? sendRedirect(reply) : fail(request, reply, unknownMfaMethod());
  }
  const code = await sendOobCode(ctx, request, reply, {
    requestType: 'signIn',
    to: method.address,
    clientId: state.clientId,
  });
  if (code === undefined) return;
  const codeHash = hashNativeCode(user.id, code);
  ctx.latestCodes.remember(state.flowId, codeHash);
  const { continuation_token, ...rest } = oobChallengeBody(
    ctx.tokens.issue({ ...state, step: 'mfa_oob', codeHash }),
    method.address,
  );
  sendJson(reply, { continuation_token, ...rest, challenge_channel: method.method });
}
