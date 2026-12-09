import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { NATIVE_AUTH_ENDPOINTS, tenantRoute } from '../../http/pathmap.js';
import { tenantGuard } from '../../http/tenant.js';
import { entraTraceHeaders } from '../requestTrace.js';
import type { GrantHandler } from '../token.js';
import type { NativeAuthContext } from './context.js';
import { createContinuationTokens } from './continuationToken.js';
import { createLatestCodes } from './latestCode.js';
import {
  continuationTokenGrant,
  handleChallenge,
  handleInitiate,
  mfaOobGrant,
  oobGrant,
  passwordGrant,
} from './signIn.js';
import {
  handleResetChallenge,
  handleResetContinue,
  handleResetPoll,
  handleResetStart,
  handleResetSubmit,
} from './resetPassword.js';
import { handleIntrospect } from './mfa.js';
import { handleSignUpChallenge, handleSignUpContinue, handleSignUpStart } from './signUp.js';

type NativeHandler = (
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<void>;

/** Every native-authentication POST route. The sign-up and reset flags only change what `start` answers. */
const ROUTES: readonly (readonly [path: string, handler: NativeHandler])[] = [
  [NATIVE_AUTH_ENDPOINTS.initiate, handleInitiate],
  [NATIVE_AUTH_ENDPOINTS.challenge, handleChallenge],
  [NATIVE_AUTH_ENDPOINTS.signUpStart, handleSignUpStart],
  [NATIVE_AUTH_ENDPOINTS.signUpChallenge, handleSignUpChallenge],
  [NATIVE_AUTH_ENDPOINTS.signUpContinue, handleSignUpContinue],
  [NATIVE_AUTH_ENDPOINTS.resetStart, handleResetStart],
  [NATIVE_AUTH_ENDPOINTS.resetChallenge, handleResetChallenge],
  [NATIVE_AUTH_ENDPOINTS.resetContinue, handleResetContinue],
  [NATIVE_AUTH_ENDPOINTS.resetSubmit, handleResetSubmit],
  [NATIVE_AUTH_ENDPOINTS.resetPoll, handleResetPoll],
  [NATIVE_AUTH_ENDPOINTS.introspect, handleIntrospect],
];

/**
 * Register the Entra External ID native-authentication routes (sign-in `/initiate` and
 * `/challenge`, sign-up and password reset under `/{tenant}/signup/v1.0` and
 * `/{tenant}/resetpassword/v1.0`) and return the `/token` grants they add (`password`, `oob`,
 * `continuation_token`) for `registerTokenRoute`. Only called with `NATIVE_AUTH=true`.
 */
export function registerNativeAuth(app: FastifyInstance): Record<string, GrantHandler> {
  const now = (): number => Date.now();
  const ctx: NativeAuthContext = {
    store: app.store,
    config: app.config,
    tokenService: app.tokenService,
    codeDelivery: app.codeDelivery,
    attributeCollection: app.attributeCollection,
    tokens: createContinuationTokens({ now }),
    latestCodes: createLatestCodes({ now }),
    now,
  };
  const guard = { preHandler: tenantGuard('oauth'), onSend: entraTraceHeaders };

  for (const [path, handler] of ROUTES) {
    app.post(
      tenantRoute(path),
      guard,
      (request: FastifyRequest, reply: FastifyReply): Promise<void> => handler(ctx, request, reply),
    );
  }

  return {
    password: passwordGrant(ctx),
    oob: oobGrant(ctx),
    mfa_oob: mfaOobGrant(ctx),
    continuation_token: continuationTokenGrant(ctx),
  };
}
