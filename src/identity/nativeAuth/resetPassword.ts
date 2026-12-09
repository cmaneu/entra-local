import type { FastifyReply, FastifyRequest } from 'fastify';
import { field } from '../clientAuth.js';
import { checkPasswordPolicy } from '../passwordPolicy.js';
import { isPasswordResetEnabled } from '../selfService.js';
import {
  bodyOf,
  codeIsCurrent,
  deliveryAddress,
  fail,
  findUserByName,
  newFlowId,
  oobChallengeBody,
  openToken,
  readOfferedChallengeTypes,
  sendJson,
  sendOobCode,
  sendRedirect,
} from './common.js';
import { resolveNativeClient, type NativeAuthContext } from './context.js';
import { hashNativeCode, inSteps, type ResetState, type ResetStep } from './continuationToken.js';
import {
  invalidOob,
  missingParam,
  passwordPolicyError,
  passwordResetDisabled,
  unsupportedGrant,
  userDisabled,
  userGone,
  userHasNoPassword,
  userNotFound,
  wrongStep,
} from './errors.js';

/**
 * Native-authentication password reset: `/resetpassword/v1.0/start` (find the account),
 * `/challenge` (send the code; calling it again is a resend), `/continue` (verify the code),
 * `/submit` (set the new password) and `/poll_completion` (report it applied). The change is
 * applied synchronously at `submit`; a replayed `submit` applies it again. The finished flow ends
 * with a `completed` token for the `continuation_token` grant.
 */

/** Seconds the client waits between `/poll_completion` calls (the R1 example value). */
export const POLL_INTERVAL_SECONDS = 2;

/**
 * Lifetime in seconds of the token `/continue` answers with (R1: the code-verified token lives
 * 10 minutes).
 */
export const RESET_CONTINUE_EXPIRES_IN_SECONDS = 600;

/**
 * A token for the reset of `userId` at `step`. Only the `oob` token carries a `codeHash`; `ttlMs`
 * overrides the standard continuation lifetime.
 */
function resetToken(
  ctx: NativeAuthContext,
  state: Pick<ResetState, 'clientId' | 'userId' | 'flowId'>,
  step: ResetStep,
  { codeHash, ttlMs }: { codeHash?: string; ttlMs?: number } = {},
): string {
  return ctx.tokens.issue(
    {
      flow: 'reset',
      step,
      clientId: state.clientId,
      flowId: state.flowId,
      userId: state.userId,
      ...(codeHash !== undefined ? { codeHash } : {}),
    },
    ttlMs,
  );
}

export async function handleResetStart(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const offered = readOfferedChallengeTypes(request, reply, body);
  if (!offered) return;

  const username = field(body, 'username');
  if (!username) return fail(request, reply, missingParam('username'));

  if (!isPasswordResetEnabled(ctx.config)) return fail(request, reply, passwordResetDisabled());

  // A disabled account is indistinguishable from an unknown one.
  const user = findUserByName(ctx, username.trim());
  if (!user || !user.accountEnabled) return fail(request, reply, userNotFound());
  // An account without a password has nothing to reset (before the redirect checks).
  if (!user.hasPassword) return fail(request, reply, userHasNoPassword());

  const address = deliveryAddress(user, ctx.store.users.listIdentities(user.id));
  if (address === null || !offered.has('oob')) {
    return sendRedirect(reply);
  }

  sendJson(reply, {
    continuation_token: resetToken(
      ctx,
      { clientId: client.app.appId, flowId: newFlowId(), userId: user.id },
      'started',
    ),
  });
}

export async function handleResetChallenge(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const offered = readOfferedChallengeTypes(request, reply, body);
  if (!offered) return;

  const clientId = client.app.appId;
  const state = openToken(ctx, request, reply, body, clientId, 'invalid_request');
  if (!state) return;
  if (!inSteps<ResetState>(state, 'reset', ['started', 'oob'])) {
    return fail(request, reply, wrongStep());
  }

  const user = ctx.store.users.getById(state.userId);
  if (!user) return fail(request, reply, userGone());
  // Disabled since `start`: the same answer as `start`, and no code is sent.
  if (!user.accountEnabled) return fail(request, reply, userNotFound());

  const address = deliveryAddress(user, ctx.store.users.listIdentities(user.id));
  if (address === null || !offered.has('oob')) {
    return sendRedirect(reply);
  }

  const code = await sendOobCode(ctx, request, reply, {
    requestType: 'passwordReset',
    to: address,
    clientId,
  });
  if (code === undefined) return;

  const codeHash = hashNativeCode(user.id, code, 'reset');
  ctx.latestCodes.remember(state.flowId, codeHash);
  sendJson(reply, oobChallengeBody(resetToken(ctx, state, 'oob', { codeHash }), address));
}

export async function handleResetContinue(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const state = openToken(ctx, request, reply, body, client.app.appId, 'invalid_request');
  if (!state) return;
  if (!inSteps<ResetState>(state, 'reset', ['oob'])) return fail(request, reply, wrongStep());

  const grantType = field(body, 'grant_type');
  if (!grantType) return fail(request, reply, missingParam('grant_type'));
  if (grantType !== 'oob') return fail(request, reply, unsupportedGrant(grantType));

  const oob = field(body, 'oob');
  if (!oob) return fail(request, reply, missingParam('oob'));
  if (!codeIsCurrent(ctx, state, oob)) return fail(request, reply, invalidOob());
  ctx.latestCodes.consume(state.flowId);

  sendJson(reply, {
    continuation_token: resetToken(ctx, state, 'verified', {
      ttlMs: RESET_CONTINUE_EXPIRES_IN_SECONDS * 1000,
    }),
    expires_in: RESET_CONTINUE_EXPIRES_IN_SECONDS,
  });
}

export async function handleResetSubmit(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const state = openToken(ctx, request, reply, body, client.app.appId, 'invalid_request');
  if (!state) return;
  if (!inSteps<ResetState>(state, 'reset', ['verified'])) {
    return fail(request, reply, wrongStep());
  }

  const newPassword = field(body, 'new_password');
  if (!newPassword) return fail(request, reply, missingParam('new_password'));
  const problem = checkPasswordPolicy(newPassword);
  if (problem) return fail(request, reply, passwordPolicyError(problem));

  const user = ctx.store.users.getById(state.userId);
  if (!user) return fail(request, reply, userGone());
  if (!user.accountEnabled) return fail(request, reply, userDisabled());

  ctx.store.users.update(user.id, { password: newPassword });
  sendJson(reply, {
    continuation_token: resetToken(ctx, state, 'submitted'),
    poll_interval: POLL_INTERVAL_SECONDS,
  });
}

export async function handleResetPoll(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const state = openToken(ctx, request, reply, body, client.app.appId, 'invalid_request');
  if (!state) return;
  if (!inSteps<ResetState>(state, 'reset', ['submitted'])) {
    return fail(request, reply, wrongStep());
  }

  if (!ctx.store.users.getById(state.userId)) return fail(request, reply, userGone());

  sendJson(reply, {
    status: 'succeeded',
    continuation_token: resetToken(ctx, state, 'completed'),
  });
}
