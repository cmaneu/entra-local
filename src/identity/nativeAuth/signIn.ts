import type { FastifyReply, FastifyRequest } from 'fastify';
import { isFederatedOnly, type User } from '../../store/types.js';
import { type GrantHandler } from '../token.js';
import { field } from '../clientAuth.js';
import { resolveResource, scopesAreValid, splitScopes } from '../scopes.js';
import {
  bodyOf,
  checkChallengeTypes,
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
import { usesEmailOtp } from '../userFlows.js';
import { AMR_PASSWORD_MFA } from '../mfa.js';
import {
  handleMfaChallenge,
  mfaRedirectReason,
  mfaRequiredAfterPassword,
  readCapabilities,
} from './mfa.js';
import { resolveNativeClient, type NativeAuthContext } from './context.js';
import {
  hashNativeCode,
  inSteps,
  type ChallengeType,
  type ContinuationState,
  type SignInState,
  type SignInStep,
} from './continuationToken.js';
import {
  invalidOob,
  invalidScope,
  missingParam,
  userDisabled,
  userGone,
  userNotFound,
  wrongPassword,
  wrongStep,
  type NativeErrorPreset,
} from './errors.js';

/**
 * Native-authentication sign-in: `/initiate` (resolve the account, pick the method), `/challenge`
 * (start the method: nothing for a password, send a code for oob; calling it again is a resend) and
 * the `password` / `oob` grants on `/token`. The account decides the method; the client's
 * `challenge_type` list only gates what it may be offered. The `continuation_token` grant (the end
 * of a sign-up or password reset) lives here too: it shares the token response with the others.
 */

/**
 * The account decides: a user with a password gets `password`, a user without one gets `oob` (needs
 * a delivery address). Either falls back to `redirect` when the client did not offer the method.
 * An app in an `emailOtp` user flow always gets `oob`, whether or not the account has a password.
 */
export function chooseSignInMethod(
  user: User,
  address: string | null,
  offered: ReadonlySet<string>,
  emailOtp = false,
): ChallengeType {
  if (user.hasPassword && !emailOtp) return offered.has('password') ? 'password' : 'redirect';
  return offered.has('oob') && address !== null ? 'oob' : 'redirect';
}

export { isFederatedOnly };

export async function handleInitiate(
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
  const capabilities = readCapabilities(request, reply, body);
  if (!capabilities) return;

  // A disabled account is let through here and rejected at `/token`.
  const user = findUserByName(ctx, username.trim());
  if (!user) return fail(request, reply, userNotFound());

  // A federated-only account (social sign-in, no local credential) cannot use native auth.
  const identities = ctx.store.users.listIdentities(user.id);
  if (isFederatedOnly(identities)) return sendRedirect(reply);

  const address = deliveryAddress(user, identities);
  const emailOtp = usesEmailOtp(ctx.config, client.app.appId);
  const method = chooseSignInMethod(user, address, offered, emailOtp);
  if (method === 'redirect') return sendRedirect(reply);
  // MFA follows the password only (not the e-mail one-time passcode sign-in); a client that cannot
  // do it inline falls back to the browser.
  const mfaReason =
    method === 'password' ? mfaRedirectReason(ctx, user, client.app.appId, capabilities) : null;
  if (mfaReason !== null) return sendRedirect(reply, mfaReason);
  sendJson(reply, {
    continuation_token: ctx.tokens.issue({
      flow: 'signin',
      step: 'initiated',
      clientId: client.app.appId,
      userId: user.id,
      challengeTypes: [...offered],
      flowId: newFlowId(),
      ...(capabilities.length > 0 ? { capabilities } : {}),
    }),
  });
}

export async function handleChallenge(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  // `challenge_type` is optional here: a list that is sent must be valid (unsupported value first,
  // then the missing `redirect`); without one the list from `/initiate` applies.
  const sent = field(body, 'challenge_type');
  const checked = sent ? checkChallengeTypes(sent) : undefined;
  if (checked && 'failure' in checked) return fail(request, reply, checked.failure);

  // Any sign-in step is accepted, so calling `/challenge` again with the newest token is a resend.
  const clientId = client.app.appId;
  const state = openToken(ctx, request, reply, body, clientId, 'invalid_grant');
  if (!state) return;
  if (state.flow !== 'signin') return fail(request, reply, wrongStep());
  if (state.step === 'mfa' || state.step === 'mfa_oob') {
    return handleMfaChallenge(ctx, request, reply, state, body);
  }
  const offered = checked ? checked.offered : new Set(state.challengeTypes);
  const challengeTypes = [...offered];

  const user = ctx.store.users.getById(state.userId);
  if (!user) return fail(request, reply, userGone());

  const address = deliveryAddress(user, ctx.store.users.listIdentities(user.id));
  const method = chooseSignInMethod(
    user,
    address,
    offered,
    usesEmailOtp(ctx.config, client.app.appId),
  );

  if (method === 'password') {
    return sendJson(reply, {
      challenge_type: 'password',
      continuation_token: ctx.tokens.issue({
        flow: 'signin',
        step: 'password',
        clientId,
        userId: user.id,
        challengeTypes,
        flowId: state.flowId,
        ...(state.capabilities ? { capabilities: state.capabilities } : {}),
      }),
    });
  }
  if (method === 'redirect' || address === null) {
    return sendRedirect(reply);
  }

  const code = await sendOobCode(ctx, request, reply, {
    requestType: 'signIn',
    to: address,
    clientId,
  });
  if (code === undefined) return;

  const codeHash = hashNativeCode(user.id, code);
  ctx.latestCodes.remember(state.flowId, codeHash);
  sendJson(
    reply,
    oobChallengeBody(
      ctx.tokens.issue({
        flow: 'signin',
        step: 'oob',
        clientId,
        userId: user.id,
        challengeTypes,
        flowId: state.flowId,
        ...(state.capabilities ? { capabilities: state.capabilities } : {}),
        codeHash,
      }),
      address,
    ),
  );
}

/** How a grant checks a credential against the opened token's user. */
interface CredentialCheck {
  /** Request field holding the credential. */
  field: string;
  /** The error to send when the credential is wrong, else `null`. */
  check: (user: User, state: ContinuationState, credential: string) => NativeErrorPreset | null;
  /** The credential is a one-time code: consume it once the grant is going to succeed. */
  singleUse?: boolean;
}

/**
 * The shared body of the native `/token` grants. `accepts` returns the user id when the opened
 * token is one this grant takes (`undefined` → `wrongStep`); `credential` is checked when set
 * (`null` for a grant whose token is the credential).
 */
function nativeGrant(
  ctx: NativeAuthContext,
  accepts: (state: ContinuationState) => string | undefined,
  credential: CredentialCheck | null,
  after?: {
    /** Further requirement once the credential and the account state are fine (for example MFA). */
    require?: (user: User, state: ContinuationState) => NativeErrorPreset | null;
    /** `amr` values the issued tokens carry. */
    amr?: readonly string[];
  },
): GrantHandler {
  return async (request, reply, _tokenCtx, body) => {
    const client = resolveNativeClient(ctx.store, ctx.config, body);
    if ('failure' in client) return fail(request, reply, client.failure);
    const app = client.app;

    const state = openToken(ctx, request, reply, body, app.appId, 'invalid_grant');
    if (!state) return;
    const userId = accepts(state);
    if (userId === undefined) return fail(request, reply, wrongStep());

    const submitted = credential ? field(body, credential.field) : undefined;
    if (credential && !submitted) return fail(request, reply, missingParam(credential.field));

    const scopes = splitScopes(field(body, 'scope') ?? '');
    if (scopes.length === 0 || !scopesAreValid(scopes, ctx.store, ctx.config)) {
      return fail(request, reply, invalidScope());
    }

    const user = ctx.store.users.getById(userId);
    if (!user) return fail(request, reply, userGone());

    // The credential is checked before the account state, so a wrong credential never reveals
    // whether the account is disabled.
    const problem = credential && submitted ? credential.check(user, state, submitted) : null;
    if (problem) return fail(request, reply, problem);
    if (!user.accountEnabled) return fail(request, reply, userDisabled());
    const outstanding = after?.require?.(user, state) ?? null;
    if (outstanding) return fail(request, reply, outstanding);
    // Consumed before the first await, so a concurrent replay of the same code is refused.
    if (credential?.singleUse) ctx.latestCodes.consume(state.flowId);

    const tokenResponse = await ctx.tokenService.buildTokenResponse({
      app,
      user,
      scopes,
      resource: resolveResource(scopes),
      nonce: null,
      grant: 'native',
      ipAddress: request.ip,
      authTime: Math.floor(ctx.now() / 1000),
      ...(after?.amr ? { amr: after.amr } : {}),
    });
    tokenResponse.scope = scopes.join(' ');
    sendJson(reply, tokenResponse);
  };
}

/** A grant that takes a sign-in token at `step`. */
function signInStepGrant(
  ctx: NativeAuthContext,
  step: SignInStep,
  credential: CredentialCheck,
  after?: Parameters<typeof nativeGrant>[3],
): GrantHandler {
  return nativeGrant(
    ctx,
    (state) => (inSteps<SignInState>(state, 'signin', [step]) ? state.userId : undefined),
    credential,
    after,
  );
}

export function passwordGrant(ctx: NativeAuthContext): GrantHandler {
  return signInStepGrant(
    ctx,
    'password',
    {
      field: 'password',
      check: (user, _state, password) =>
        ctx.store.users.verifyPassword(user.id, password) ? null : wrongPassword(),
    },
    {
      require: (user, state) =>
        state.flow === 'signin' ? mfaRequiredAfterPassword(ctx, user, state) : null,
    },
  );
}

/** `grant_type=mfa_oob`: the second-factor code of an MFA sign-in; the tokens carry `amr` `pwd mfa`. */
export function mfaOobGrant(ctx: NativeAuthContext): GrantHandler {
  return signInStepGrant(
    ctx,
    'mfa_oob',
    {
      field: 'oob',
      check: (_user, state, oob) => (codeIsCurrent(ctx, state, oob) ? null : invalidOob()),
      singleUse: true,
    },
    { amr: AMR_PASSWORD_MFA },
  );
}

export function oobGrant(ctx: NativeAuthContext): GrantHandler {
  return signInStepGrant(ctx, 'oob', {
    field: 'oob',
    check: (_user, state, oob) => (codeIsCurrent(ctx, state, oob) ? null : invalidOob()),
    singleUse: true,
  });
}

/**
 * The `continuation_token` grant: signs in the user a finished sign-up or password reset ended
 * with. Only a `completed` sign-up or reset token is accepted; `username` is ignored.
 */
export function continuationTokenGrant(ctx: NativeAuthContext): GrantHandler {
  return nativeGrant(
    ctx,
    (state) =>
      (state.flow === 'signup' || state.flow === 'reset') &&
      state.step === 'completed' &&
      state.userId !== undefined
        ? state.userId
        : undefined,
    null,
  );
}
