import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config/schema.js';
import { TENANT_ENDPOINTS, tenantRoute } from '../http/pathmap.js';
import { tenantGuard } from '../http/tenant.js';
import type { Store } from '../store/store.js';
import type { AppRegistration, User } from '../store/types.js';
import type { TokenService } from '../tokens/service.js';
import {
  createAuthStateSigner,
  createSignedStateSigner,
  type AuthorizeState,
  type AuthStateSigner,
  type SignedStateSigner,
} from './authState.js';
import { buildIssuer } from './metadata.js';
import { resolveResource, scopesAreValid, splitScopes } from './scopes.js';
import { primaryLanguageTag } from './codeDelivery.js';
import { correlationId } from './token.js';
import { AMR_MFA_ONLY, AMR_OTP, AMR_PASSWORD, AMR_PASSWORD_MFA, mfaPolicyFor } from './mfa.js';
import {
  createMfaCodeLedger,
  runHostedMfaStep,
  startHostedMfa,
  type HostedMfaBase,
  type HostedMfaDeps,
  type HostedMfaOutcome,
  type MfaCodeLedger,
  type MfaState,
} from './mfaHosted.js';
import { MFA_FIELDS } from './mfaPage.js';
import {
  EMAIL_OTP_FLOW,
  renderEmailOtpEntry,
  runEmailOtpStep,
  type EmailOtpState,
} from './emailOtpSignIn.js';
import { usesEmailOtp } from './userFlows.js';
import {
  isPasswordResetEnabled,
  runSelfServiceStep,
  type SelfServiceBase,
  type SelfServiceState,
} from './selfService.js';
import { renderFederationButtons } from './federation/page.js';
import { registerFederationRoutes } from './federation/routes.js';
import { idpsForApp, matchDomainHint, simulatePath } from './federation/providers.js';
import {
  renderAccountPicker,
  renderErrorPage,
  renderPasswordForm,
  SIGNIN_FIELDS,
  SS_FIELDS,
} from './signinPage.js';

/**
 * `GET|POST /{tenant}/oauth2/v2.0/authorize` (feature #6): validate the authorization request,
 * render the interactive account-picker (or password form) sign-in page, honor an existing emulator
 * session for SSO, and on selection issue an authorization code and redirect back to the registered
 * `redirect_uri`. Replaces the reserved `501` stub for this exact path.
 *
 * Security invariants: an invalid/unregistered `client_id` or `redirect_uri` renders a 400 error
 * page and NEVER redirects (open-redirect protection); all other invalid requests redirect back to
 * the validated `redirect_uri` with an OAuth `error`. The interactive POST resumes the original
 * request from a signed, integrity-protected hidden field.
 */

/** Session cookie name. */
const SESSION_COOKIE = 'el_session';
/** Interactive session lifetime (seconds) — 8h; backs both the cookie Max-Age and the row TTL. */
const SESSION_LIFETIME_SECONDS = 8 * 60 * 60;

/** Cookie tracking UPNs already used to sign in on this device (UX hint for the many-users picker). */
const RECENT_COOKIE = 'el_recent';
/** Cap on remembered recent accounts. */
const RECENT_MAX = 8;
/** Recent-accounts cookie lifetime (30 days). */
const RECENT_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** Read the device's previously-used UPNs from the recent cookie (most-recent first). */
function readRecentUpns(request: FastifyRequest): string[] {
  const raw = request.cookies[RECENT_COOKIE];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string').slice(0, RECENT_MAX);
    }
  } catch {
    /* malformed cookie — ignore */
  }
  return [];
}

/** Record a successfully-used UPN at the front of the recent cookie (deduped, capped). */
function rememberRecentUpn(request: FastifyRequest, reply: FastifyReply, upn: string): void {
  const current = readRecentUpns(request);
  const next = [upn, ...current.filter((u) => u.toLowerCase() !== upn.toLowerCase())].slice(
    0,
    RECENT_MAX,
  );
  void reply.setCookie(RECENT_COOKIE, JSON.stringify(next), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: RECENT_COOKIE_MAX_AGE,
  });
}

/** Resolve an enabled user by UPN, case-insensitively, within the configured tenant. */
function resolveUserByEmail(store: Store, email: string): User | undefined {
  const exact = store.users.getByUpn(email);
  if (exact) return exact;
  const lower = email.toLowerCase();
  return store.users.list({ top: 1000 }).find((u) => u.userPrincipalName.toLowerCase() === lower);
}

type ParamSource = Record<string, unknown> | undefined;

/** Read a single string param from a parsed query/body record (first value wins for arrays). */
function getParam(source: ParamSource, key: string): string | undefined {
  if (!source) return undefined;
  const v = source[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

interface ValidatedAuthorize {
  app: AppRegistration;
  redirectUri: string;
  responseMode: 'query' | 'fragment' | 'form_post';
  scope: string;
  scopes: string[];
  resource: string | null;
  state?: string;
  nonce?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  prompt?: string;
  loginHint?: string;
  /** `max_age` (seconds): a session older than this must re-authenticate. */
  maxAge?: number;
  domainHint?: string;
}

type ValidationOutcome =
  | { kind: 'errorPage'; title: string; message: string }
  | {
      kind: 'redirectError';
      redirectUri: string;
      responseMode: 'query' | 'fragment' | 'form_post';
      error: string;
      description: string;
      state?: string;
    }
  | { kind: 'ok'; validated: ValidatedAuthorize };

/** Validate an authorization request (the rules in spec §"Validation rules (authorize)"). */
function validateAuthorize(source: ParamSource, store: Store, config: Config): ValidationOutcome {
  const clientId = getParam(source, 'client_id');
  if (!clientId) {
    return { kind: 'errorPage', title: 'Invalid request', message: 'Missing client_id parameter.' };
  }
  const app = store.apps.getByAppId(clientId);
  if (!app) {
    return {
      kind: 'errorPage',
      title: 'Unknown application',
      message: `No application is registered with client_id '${clientId}'.`,
    };
  }

  const redirectUri = getParam(source, 'redirect_uri');
  if (!redirectUri) {
    return {
      kind: 'errorPage',
      title: 'Invalid request',
      message: 'Missing redirect_uri parameter.',
    };
  }
  const registered = store.apps.listRedirectUris(app.appId).some((r) => r.uri === redirectUri);
  if (!registered) {
    return {
      kind: 'errorPage',
      title: 'Invalid redirect URI',
      message: `The redirect URI '${redirectUri}' is not registered for this application.`,
    };
  }

  // redirect_uri is now trusted — remaining errors redirect back to it.
  const responseModeRaw = getParam(source, 'response_mode') ?? 'query';
  if (
    responseModeRaw !== 'query' &&
    responseModeRaw !== 'fragment' &&
    responseModeRaw !== 'form_post'
  ) {
    return {
      kind: 'redirectError',
      redirectUri,
      responseMode: 'query',
      error: 'invalid_request',
      description: `Unsupported response_mode '${responseModeRaw}'.`,
      state: getParam(source, 'state'),
    };
  }
  const responseMode = responseModeRaw as 'query' | 'fragment' | 'form_post';
  const state = getParam(source, 'state');

  const redirErr = (error: string, description: string): ValidationOutcome => ({
    kind: 'redirectError',
    redirectUri,
    responseMode,
    error,
    description,
    state,
  });

  const responseType = getParam(source, 'response_type');
  if (responseType !== 'code') {
    return redirErr('unsupported_response_type', "Only response_type 'code' is supported.");
  }

  const scope = getParam(source, 'scope');
  if (!scope || splitScopes(scope).length === 0) {
    return redirErr('invalid_request', 'Missing scope parameter.');
  }
  const scopes = splitScopes(scope);
  if (!scopesAreValid(scopes, store, config)) {
    return redirErr('invalid_scope', 'One or more requested scopes are not registered or allowed.');
  }

  const codeChallenge = getParam(source, 'code_challenge');
  const codeChallengeMethod = getParam(source, 'code_challenge_method');
  if (!app.isConfidential && !codeChallenge) {
    return redirErr('invalid_request', 'A PKCE code_challenge is required for public clients.');
  }
  if (codeChallenge) {
    const method = codeChallengeMethod ?? 'plain';
    if (method !== 'S256' && method !== 'plain') {
      return redirErr('invalid_request', `Unsupported code_challenge_method '${method}'.`);
    }
  }

  const maxAgeRaw = getParam(source, 'max_age');
  let maxAge: number | undefined;
  if (maxAgeRaw !== undefined) {
    if (!/^\d{1,10}$/.test(maxAgeRaw.trim())) {
      return redirErr('invalid_request', "The 'max_age' parameter must be a non-negative integer.");
    }
    maxAge = Number(maxAgeRaw.trim());
  }

  const validated: ValidatedAuthorize = {
    app,
    redirectUri,
    responseMode,
    scope,
    scopes,
    resource: resolveResource(scopes),
    ...(state !== undefined ? { state } : {}),
    ...(getParam(source, 'nonce') !== undefined ? { nonce: getParam(source, 'nonce') } : {}),
    ...(codeChallenge !== undefined ? { codeChallenge } : {}),
    ...(codeChallengeMethod !== undefined ? { codeChallengeMethod } : {}),
    ...(getParam(source, 'prompt') !== undefined ? { prompt: getParam(source, 'prompt') } : {}),
    ...(getParam(source, 'login_hint') !== undefined
      ? { loginHint: getParam(source, 'login_hint') }
      : {}),
    ...(maxAge !== undefined ? { maxAge } : {}),
    ...(getParam(source, 'domain_hint') !== undefined
      ? { domainHint: getParam(source, 'domain_hint') }
      : {}),
  };
  return { kind: 'ok', validated };
}

/** Build the redirect URL appending params per `response_mode` (query or fragment). */
function buildRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
  mode: 'query' | 'fragment',
): string {
  const url = new URL(redirectUri);
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.append(k, v);
  }
  if (mode === 'fragment') {
    url.hash = sp.toString();
  } else {
    for (const [k, v] of sp) url.searchParams.append(k, v);
  }
  return url.toString();
}

/** Build a form_post response HTML document with auto-submitting form (OAuth 2.0 Form Post Response Mode RFC 8693). */
function buildFormPostResponse(
  redirectUri: string,
  params: Record<string, string | undefined>,
  method: string = 'POST',
): string {
  const formInputs = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(
      ([k, v]) =>
        `    <input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v as string)}">`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Redirecting...</title>
</head>
<body onload="document.forms[0].submit();">
  <form method="${escapeHtml(method)}" action="${escapeHtml(redirectUri)}">
${formInputs}
    <noscript>
      <p>JavaScript is disabled. Please click the button below to continue:</p>
      <button type="submit">Continue</button>
    </noscript>
  </form>
</body>
</html>`;
}

/** Escape HTML special characters to prevent injection. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Send an HTML response with no-store caching. */
function sendHtml(reply: FastifyReply, status: number, html: string): void {
  void reply
    .code(status)
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(html);
}

/** Convert an AuthorizeState (from a verified signed field) into a ValidatedAuthorize. */
function stateToValidated(state: AuthorizeState, app: AppRegistration): ValidatedAuthorize {
  return {
    app,
    redirectUri: state.redirectUri,
    responseMode: state.responseMode,
    scope: state.scope,
    scopes: state.scopes,
    resource: state.resource,
    ...(state.state !== undefined ? { state: state.state } : {}),
    ...(state.nonce !== undefined ? { nonce: state.nonce } : {}),
    ...(state.codeChallenge !== undefined ? { codeChallenge: state.codeChallenge } : {}),
    ...(state.codeChallengeMethod !== undefined
      ? { codeChallengeMethod: state.codeChallengeMethod }
      : {}),
    ...(state.maxAge !== undefined ? { maxAge: state.maxAge } : {}),
  };
}

/** Convert a ValidatedAuthorize into the snapshot embedded in the signed hidden field. */
function validatedToState(v: ValidatedAuthorize): AuthorizeState {
  return {
    clientId: v.app.appId,
    redirectUri: v.redirectUri,
    scope: v.scope,
    responseMode: v.responseMode,
    resource: v.resource,
    scopes: v.scopes,
    ...(v.state !== undefined ? { state: v.state } : {}),
    ...(v.nonce !== undefined ? { nonce: v.nonce } : {}),
    ...(v.codeChallenge !== undefined ? { codeChallenge: v.codeChallenge } : {}),
    ...(v.codeChallengeMethod !== undefined ? { codeChallengeMethod: v.codeChallengeMethod } : {}),
    ...(v.maxAge !== undefined ? { maxAge: v.maxAge } : {}),
  };
}

interface AuthorizeContext {
  store: Store;
  config: Config;
  tokenService: TokenService;
  signer: AuthStateSigner;
  /** Signer for the self-service flow's second state (`__el_ss`). */
  ssSigner: SignedStateSigner<SelfServiceState>;
  /** Signer for the e-mail one-time-passcode sign-in's state (`__el_ss`). */
  otpSigner: SignedStateSigner<EmailOtpState>;
  /** Signer for the hosted MFA challenge's state (`__el_mfa`). */
  mfaSigner: SignedStateSigner<MfaState>;
  /** The one code each live hosted MFA challenge accepts. */
  mfaCodes: MfaCodeLedger;
  /** The one code each live e-mail OTP sign-in attempt accepts. */
  otpCodes: MfaCodeLedger;
  /** The one code each live hosted sign-up / password-reset attempt accepts. */
  ssCodes: MfaCodeLedger;
  issuer: string;
}

/** Issue an authorization code for the (app, user) and redirect back with `code` + `state`. */
function issueCodeAndRedirect(
  reply: FastifyReply,
  ctx: AuthorizeContext,
  v: ValidatedAuthorize,
  user: User,
  authTime: number,
  idp?: string,
  amr?: readonly string[],
): void {
  const code = ctx.tokenService.issueAuthCode({
    appId: v.app.appId,
    userId: user.id,
    redirectUri: v.redirectUri,
    scopes: v.scopes,
    resource: v.resource,
    codeChallenge: v.codeChallenge ?? null,
    codeChallengeMethod: v.codeChallengeMethod ?? null,
    nonce: v.nonce ?? null,
    authTime,
    authTimeClaim: v.maxAge !== undefined,
    idp: idp ?? null,
    ...(amr?.includes('mfa') ? { amr } : {}),
  });
  const params = { code, ...(v.state !== undefined ? { state: v.state } : {}) };

  if (v.responseMode === 'form_post') {
    const html = buildFormPostResponse(v.redirectUri, params);
    sendHtml(reply, 200, html);
  } else {
    const url = buildRedirect(v.redirectUri, params, v.responseMode);
    void reply.header('cache-control', 'no-store').redirect(url, 302);
  }
}

/** Send an authorize error redirect (RFC 6749 §4.1.2.1) back to the validated redirect_uri. */
function redirectError(
  reply: FastifyReply,
  o: ValidationOutcome & { kind: 'redirectError' },
): void {
  // Error responses always use query/fragment (RFC 8693 form_post is for successful responses only)
  const errorResponseMode: 'query' | 'fragment' =
    o.responseMode === 'form_post' ? 'query' : o.responseMode;
  const url = buildRedirect(
    o.redirectUri,
    {
      error: o.error,
      error_description: o.description,
      ...(o.state !== undefined ? { state: o.state } : {}),
    },
    errorResponseMode,
  );
  void reply.header('cache-control', 'no-store').redirect(url, 302);
}

/** Resolve a valid (non-expired, enabled-user) session from the request cookie, if any. */
function resolveSession(
  request: FastifyRequest,
  store: Store,
): { user: User; authTime: number; amr: string[] } | undefined {
  const sid = request.cookies[SESSION_COOKIE];
  if (!sid) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const session = store.sessions.get(sid);
  if (!session || session.expiresAt <= now) return undefined;
  const user = store.users.getById(session.userId);
  if (!user || !user.accountEnabled) return undefined;
  return { user, authTime: session.createdAt, amr: session.amr };
}

/** Whether `hint` (a `login_hint`) names `user`: UPN, mail or a sign-in identity, any case. */
function hintMatches(store: Store, user: User, hint: string): boolean {
  const lower = hint.trim().toLowerCase();
  return (
    user.userPrincipalName.toLowerCase() === lower ||
    (user.mail ?? '').toLowerCase() === lower ||
    store.users
      .listIdentities(user.id)
      .some((i) => i.signInType !== 'federated' && i.issuerAssignedId.toLowerCase() === lower)
  );
}

/** Render the appropriate sign-in surface (account-picker or password form) for a validated req. */
function renderSignIn(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  tenant: string,
  v: ValidatedAuthorize,
  opts: { error?: string; username?: string | null } = {},
): void {
  const actionPath = `/${tenant}/${TENANT_ENDPOINTS.authorize}`;
  const signedState = ctx.signer.sign(validatedToState(v));
  if (usesEmailOtp(ctx.config, v.app.appId)) {
    sendHtml(
      reply,
      200,
      renderEmailOtpEntry(
        selfServiceBase(request, ctx, tenant, v, signedState),
        v.loginHint ?? '',
        undefined,
        renderFederationButtons(tenant, idpsForApp(ctx.config, v.app.appId), signedState),
      ),
    );
    return;
  }
  const shared = {
    actionPath,
    signedState,
    appName: v.app.displayName,
    continueTo: v.redirectUri,
    tenantId: ctx.config.tenantId,
    issuer: ctx.issuer,
    selfServiceSignUp: ctx.config.selfServiceSignUp,
    passwordReset: isPasswordResetEnabled(ctx.config),
    federationHtml: renderFederationButtons(
      tenant,
      idpsForApp(ctx.config, v.app.appId),
      signedState,
    ),
  };
  if (ctx.config.requirePassword) {
    sendHtml(
      reply,
      200,
      renderPasswordForm({
        ...shared,
        username: opts.username ?? v.loginHint ?? null,
        error: opts.error ?? null,
      }),
    );
    return;
  }
  sendHtml(
    reply,
    200,
    renderAccountPicker({
      ...shared,
      users: store_enabledUsers(ctx.store),
      recentUpns: readRecentUpns(request),
      loginHint: v.loginHint ?? null,
      error: opts.error ?? null,
    }),
  );
}

/** The page chrome shared by the self-service style pages (sign-up, reset, e-mail OTP). */
function selfServiceBase(
  request: FastifyRequest,
  ctx: AuthorizeContext,
  tenant: string,
  v: ValidatedAuthorize,
  signedState: string,
): SelfServiceBase {
  return {
    actionPath: `/${tenant}/${TENANT_ENDPOINTS.authorize}`,
    signedState,
    appName: v.app.displayName,
    continueTo: v.redirectUri,
    tenantId: ctx.config.tenantId,
    issuer: ctx.issuer,
    clientId: v.app.appId,
    selfServiceSignUp: ctx.config.selfServiceSignUp,
    locale: primaryLanguageTag(request.headers['accept-language']),
    clientIp: request.ip,
    correlationId: correlationId(request),
  };
}

/** Enabled users for the configured tenant, ordered for a stable picker. */
function store_enabledUsers(store: Store): User[] {
  return store.users.list({ top: 100 }).filter((u) => u.accountEnabled);
}

/** Handle an initial authorize request (GET, or POST without the signed sign-in field). */
async function handleInitialAuthorize(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  source: ParamSource,
): Promise<void> {
  const tenant = (request.params as { tenant?: string }).tenant ?? ctx.config.tenantId;
  const outcome = validateAuthorize(source, ctx.store, ctx.config);
  if (outcome.kind === 'errorPage') {
    sendHtml(
      reply,
      400,
      renderErrorPage({
        title: outcome.title,
        message: outcome.message,
        tenantId: ctx.config.tenantId,
        issuer: ctx.issuer,
      }),
    );
    return;
  }
  if (outcome.kind === 'redirectError') {
    redirectError(reply, outcome);
    return;
  }

  const v = outcome.validated;
  const prompt = v.prompt;
  // The SSO session only counts when it is recent enough (`max_age`) and belongs to the account
  // a `login_hint` names; otherwise the request needs an interactive sign-in.
  const found = resolveSession(request, ctx.store);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const session =
    found &&
    (v.maxAge === undefined || nowSeconds - found.authTime <= v.maxAge) &&
    (v.loginHint === undefined || hintMatches(ctx.store, found.user, v.loginHint))
      ? found
      : undefined;

  // An app that requires MFA accepts an SSO session only when it already carries `mfa`
  // (Conditional Access "require multifactor authentication"); otherwise a challenge is needed.
  // (MFA does not apply to the e-mail one-time passcode sign-in method, as in External ID.)
  const mfaPolicy = usesEmailOtp(ctx.config, v.app.appId)
    ? undefined
    : mfaPolicyFor(ctx.config, v.app.appId);
  const sessionNeedsMfa =
    session !== undefined && mfaPolicy !== undefined && !session.amr.includes('mfa');

  if (prompt === 'none') {
    if (session && sessionNeedsMfa) {
      redirectError(reply, {
        kind: 'redirectError',
        redirectUri: v.redirectUri,
        responseMode: v.responseMode,
        error: 'interaction_required',
        description:
          `AADSTS50076: Due to a configuration change made by your administrator, or because you ` +
          `moved to a new location, you must use multi-factor authentication to access '${v.app.appId}'.`,
        ...(v.state !== undefined ? { state: v.state } : {}),
      });
    } else if (session) {
      issueCodeAndRedirect(reply, ctx, v, session.user, session.authTime, undefined, session.amr);
    } else {
      redirectError(reply, {
        kind: 'redirectError',
        redirectUri: v.redirectUri,
        responseMode: v.responseMode,
        error: 'login_required',
        description:
          'AADSTS50058: A silent sign-in request was sent but no user is signed in. ' +
          'The session cookie is missing, expired, too old for max_age or belongs to another account.',
        ...(v.state !== undefined ? { state: v.state } : {}),
      });
    }
    return;
  }

  // `prompt=create` goes straight to self-service sign-up (skipping SSO) when it is enabled;
  // otherwise it is ignored like any other unknown prompt value.
  if (prompt === 'create' && ctx.config.selfServiceSignUp) {
    await handleSelfService(request, reply, ctx, tenant, v, ctx.signer.sign(validatedToState(v)), {
      [SS_FIELDS.flow]: 'signup',
    });
    return;
  }

  const forceInteractive = prompt === 'select_account' || prompt === 'login';
  if (session && !forceInteractive) {
    if (sessionNeedsMfa && mfaPolicy) {
      const outcome = await startHostedMfa(
        hostedMfaDeps(request, ctx),
        hostedMfaBase(request, ctx, tenant, v, ctx.signer.sign(validatedToState(v))),
        session.user,
        mfaPolicy,
        [...new Set([...session.amr, 'mfa'])],
      );
      finishMfa(request, reply, ctx, v, outcome);
      return;
    }
    issueCodeAndRedirect(reply, ctx, v, session.user, session.authTime, undefined, session.amr);
    return;
  }

  // `domain_hint` naming one of the flow's identity providers skips the picker.
  const hinted = matchDomainHint(idpsForApp(ctx.config, v.app.appId), v.domainHint);
  if (hinted) {
    const signed = ctx.signer.sign(validatedToState(v));
    void reply
      .header('cache-control', 'no-store')
      .redirect(`${simulatePath(tenant, hinted.id)}?state=${encodeURIComponent(signed)}`, 302);
    return;
  }

  renderSignIn(request, reply, ctx, tenant, v);
}

/** Handle the interactive sign-in submission (POST carrying the signed `__el_state` field). */
async function handleSignInSubmit(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  body: Record<string, unknown>,
): Promise<void> {
  const tenant = (request.params as { tenant?: string }).tenant ?? ctx.config.tenantId;
  const signed = getParam(body, SIGNIN_FIELDS.state);
  const state = signed ? ctx.signer.verify(signed) : undefined;
  if (!state) {
    sendHtml(
      reply,
      400,
      renderErrorPage({
        title: 'Invalid request',
        message: 'The sign-in request could not be verified. Please restart sign-in.',
        tenantId: ctx.config.tenantId,
        issuer: ctx.issuer,
      }),
    );
    return;
  }

  // Defense-in-depth: re-validate client + redirect against the store (never trust the field alone).
  const app = ctx.store.apps.getByAppId(state.clientId);
  const registered =
    app && ctx.store.apps.listRedirectUris(app.appId).some((r) => r.uri === state.redirectUri);
  if (!app || !registered) {
    sendHtml(
      reply,
      400,
      renderErrorPage({
        title: 'Invalid request',
        message: 'The application or redirect URI is no longer valid.',
        tenantId: ctx.config.tenantId,
        issuer: ctx.issuer,
      }),
    );
    return;
  }

  const v = stateToValidated(state, app);

  // The MFA challenge page posts back with its own signed state; it only applies to apps whose
  // user flow requires MFA (otherwise the marker is ignored and the POST is handled as a sign-in).
  const mfaPolicy = mfaPolicyFor(ctx.config, app.appId);
  if (mfaPolicy && getParam(body, MFA_FIELDS.mfa) !== undefined) {
    const outcome = await runHostedMfaStep(
      hostedMfaDeps(request, ctx),
      hostedMfaBase(request, ctx, tenant, v, signed as string),
      mfaPolicy,
      body,
    );
    finishMfa(request, reply, ctx, v, outcome);
    return;
  }

  // Self-service steps carry a flow marker; a marker for an unknown or disabled flow is ignored
  // and sign-in is simply re-rendered (no state change). Device-code approval pages never offer
  // these flows (they do not pass the link options to the renderers).
  const flow = getParam(body, SS_FIELDS.flow);
  if (flow === EMAIL_OTP_FLOW && usesEmailOtp(ctx.config, app.appId)) {
    const outcome = await runEmailOtpStep(
      {
        store: ctx.store,
        signer: ctx.otpSigner,
        codes: ctx.otpCodes,
        now: Date.now,
        deliver: request.server.codeDelivery.deliverCode,
      },
      selfServiceBase(request, ctx, tenant, v, signed as string),
      body,
      '',
    );
    if (outcome.kind === 'html') sendHtml(reply, outcome.status, outcome.html);
    else if (outcome.kind === 'signedIn') {
      completeSignIn(request, reply, ctx, v, outcome.user, undefined, AMR_OTP);
    }
    return;
  }
  if (flow !== undefined) {
    await handleSelfService(request, reply, ctx, tenant, v, signed as string, body);
    return;
  }

  // An emailOtp app signs in with the e-mail code only (native authentication forces `oob` too):
  // a posted password or picker selection never completes the sign-in, the e-mail page is shown.
  if (usesEmailOtp(ctx.config, app.appId)) {
    renderSignIn(request, reply, ctx, tenant, v);
    return;
  }

  let user: User | undefined;
  if (ctx.config.requirePassword) {
    const username = getParam(body, SIGNIN_FIELDS.username) ?? '';
    const password = getParam(body, SIGNIN_FIELDS.password) ?? '';
    const candidate = ctx.store.users.findBySignInName(username);
    if (
      !candidate ||
      !candidate.accountEnabled ||
      !ctx.store.users.verifyPassword(candidate.id, password)
    ) {
      renderSignIn(request, reply, ctx, tenant, v, {
        error: 'That username or password is incorrect. Please try again.',
        username,
      });
      return;
    }
    user = candidate;
  } else {
    // The picker posts a selected account id (`__el_user`); the many-users view posts a typed
    // account email (`__el_email`) instead. Prefer the explicit id when both are present.
    const userId = getParam(body, SIGNIN_FIELDS.user) ?? '';
    const email = (getParam(body, SIGNIN_FIELDS.email) ?? '').trim();
    const candidate = userId
      ? ctx.store.users.getById(userId)
      : email
        ? resolveUserByEmail(ctx.store, email)
        : undefined;
    if (!candidate || !candidate.accountEnabled || candidate.tenantId !== ctx.config.tenantId) {
      renderSignIn(request, reply, ctx, tenant, v, {
        error: 'That account is not available. Please choose another account.',
      });
      return;
    }
    user = candidate;
  }

  if (mfaPolicy) {
    const outcome = await startHostedMfa(
      hostedMfaDeps(request, ctx),
      hostedMfaBase(request, ctx, tenant, v, signed as string),
      user,
      mfaPolicy,
      [...(ctx.config.requirePassword ? AMR_PASSWORD_MFA : AMR_MFA_ONLY)],
    );
    finishMfa(request, reply, ctx, v, outcome);
    return;
  }

  completeSignIn(
    request,
    reply,
    ctx,
    v,
    user,
    undefined,
    ctx.config.requirePassword ? AMR_PASSWORD : undefined,
  );
}

function hostedMfaDeps(request: FastifyRequest, ctx: AuthorizeContext): HostedMfaDeps {
  return {
    store: ctx.store,
    config: ctx.config,
    signer: ctx.mfaSigner,
    codes: ctx.mfaCodes,
    now: Date.now,
    deliver: request.server.codeDelivery.deliverCode,
  };
}

function hostedMfaBase(
  request: FastifyRequest,
  ctx: AuthorizeContext,
  tenant: string,
  v: ValidatedAuthorize,
  signedState: string,
): HostedMfaBase {
  return {
    actionPath: `/${tenant}/${TENANT_ENDPOINTS.authorize}`,
    signedState,
    appName: v.app.displayName,
    continueTo: v.redirectUri,
    tenantId: ctx.config.tenantId,
    issuer: ctx.issuer,
    clientId: v.app.appId,
    locale: primaryLanguageTag(request.headers['accept-language']),
    clientIp: request.ip,
    correlationId: correlationId(request),
  };
}

/** Turn an MFA outcome into a response: the challenge/error page, or the completed sign-in. */
function finishMfa(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  v: ValidatedAuthorize,
  outcome: HostedMfaOutcome,
): void {
  if (outcome.kind === 'html') {
    sendHtml(reply, outcome.status, outcome.html);
    return;
  }
  completeSignIn(request, reply, ctx, v, outcome.user, undefined, outcome.amr);
}

/**
 * Complete an interactive sign-in for `user`: create the SSO session + cookie, remember the account
 * on this device and issue the authorization code to the validated redirect URI. Shared by the
 * normal sign-in and the self-service flows.
 */
function completeSignIn(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  v: ValidatedAuthorize,
  user: User,
  idp?: string,
  amr?: readonly string[],
): void {
  const now = Math.floor(Date.now() / 1000);
  const session = ctx.store.sessions.create({
    userId: user.id,
    expiresAt: now + SESSION_LIFETIME_SECONDS,
    ...(amr ? { amr } : {}),
  });
  void reply.setCookie(SESSION_COOKIE, session.id, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: ctx.config.tls.enabled,
    maxAge: SESSION_LIFETIME_SECONDS,
  });

  // Remember this account on the device so the many-users picker can surface it next time.
  // Set after the session cookie so the session cookie stays the primary `Set-Cookie`.
  rememberRecentUpn(request, reply, user.userPrincipalName);

  issueCodeAndRedirect(reply, ctx, v, user, now, idp, amr);
}

/** Run one self-service step and turn its outcome into a response. */
async function handleSelfService(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: AuthorizeContext,
  tenant: string,
  v: ValidatedAuthorize,
  signedState: string,
  body: Record<string, unknown>,
): Promise<void> {
  // Unknown flows, and flows that are switched off, re-render sign-in with no state change.
  const flow = getParam(body, SS_FIELDS.flow);
  const enabled =
    (flow === 'signup' && ctx.config.selfServiceSignUp) ||
    (flow === 'reset' && isPasswordResetEnabled(ctx.config));
  if (!enabled) {
    renderSignIn(request, reply, ctx, tenant, v);
    return;
  }
  const base: SelfServiceBase = {
    actionPath: `/${tenant}/${TENANT_ENDPOINTS.authorize}`,
    signedState,
    appName: v.app.displayName,
    continueTo: v.redirectUri,
    tenantId: ctx.config.tenantId,
    issuer: ctx.issuer,
    clientId: v.app.appId,
    locale: primaryLanguageTag(request.headers['accept-language']),
    clientIp: request.ip,
    correlationId: correlationId(request),
  };
  const outcome = await runSelfServiceStep(
    {
      store: ctx.store,
      config: ctx.config,
      signer: ctx.ssSigner,
      codes: ctx.ssCodes,
      now: Date.now,
      deliver: request.server.codeDelivery.deliverCode,
      attributeCollection: request.server.attributeCollection,
    },
    base,
    body,
    v.loginHint ?? '',
    flow,
  );
  switch (outcome.kind) {
    case 'html':
      sendHtml(reply, outcome.status, outcome.html);
      return;
    case 'signedIn':
      completeSignIn(request, reply, ctx, v, outcome.user);
      return;
    case 'signIn':
      renderSignIn(
        request,
        reply,
        ctx,
        tenant,
        { ...v, loginHint: outcome.hint },
        { username: outcome.hint },
      );
      return;
  }
}

/**
 * Register the real `/authorize` GET + POST handlers (replacing the reserved `501` stubs). The
 * tenant guard keeps an unknown tenant as a JSON `400 invalid_request` (locked routing contract).
 */
export function registerAuthorizeRoutes(app: FastifyInstance): void {
  const ctx: AuthorizeContext = {
    store: app.store,
    config: app.config,
    tokenService: app.tokenService,
    signer: createAuthStateSigner(),
    ssSigner: createSignedStateSigner<SelfServiceState>(),
    otpSigner: createSignedStateSigner<EmailOtpState>(),
    mfaSigner: createSignedStateSigner<MfaState>(),
    mfaCodes: createMfaCodeLedger(),
    otpCodes: createMfaCodeLedger(),
    ssCodes: createMfaCodeLedger(() => Date.now()),
    issuer: buildIssuer(app.config),
  };
  const guard = { preHandler: tenantGuard('oauth') };

  registerFederationRoutes(app, {
    signer: ctx.signer,
    complete: (request, reply, state, user, idp) => {
      const client = ctx.store.apps.getByAppId(state.clientId);
      if (!client) return;
      completeSignIn(request, reply, ctx, stateToValidated(state, client), user, idp);
    },
  });

  app.get(
    tenantRoute(TENANT_ENDPOINTS.authorize),
    guard,
    (request: FastifyRequest, reply: FastifyReply): Promise<void> =>
      handleInitialAuthorize(request, reply, ctx, request.query as ParamSource),
  );

  app.post(
    tenantRoute(TENANT_ENDPOINTS.authorize),
    guard,
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (typeof body[SIGNIN_FIELDS.state] === 'string') {
        await handleSignInSubmit(request, reply, ctx, body);
      } else {
        await handleInitialAuthorize(request, reply, ctx, body);
      }
    },
  );
}
