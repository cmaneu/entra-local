import { decodeJwt } from 'jose';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config/schema.js';
import { TENANT_ENDPOINTS, tenantRoute } from '../http/pathmap.js';
import { tenantGuard } from '../http/tenant.js';
import type { Store } from '../store/store.js';
import { buildIssuer } from './metadata.js';
import { renderSignedOutPage } from './signinPage.js';

/**
 * Front-channel logout / end-session endpoint (feature #9): `GET /{tenant}/oauth2/v2.0/logout`.
 * Clears the emulator SSO session (the `sessions` row + the signed cookie) and, when a validated
 * `post_logout_redirect_uri` is supplied, renders a signed-out page with a "Return to application"
 * link to it; otherwise it renders the signed-out page without that link. Replaces the reserved
 * `501` stub advertised by discovery (#4) as `end_session_endpoint`.
 *
 * Security: the "Return to application" link is shown only when `post_logout_redirect_uri`
 * **exactly** matches a redirect URI registered for the resolved `client_id` (the `client_id`
 * param, or — best-effort, signature NOT enforced — the `id_token_hint`'s `aud`). With no
 * resolvable `client_id` or no exact match the page is rendered without the link.
 *
 * With `LOGOUT_REDIRECT=true` (default off) a validated `post_logout_redirect_uri` instead gets a
 * `302` to it (with `state` appended), like real Entra; the session and cookie are cleared first.
 * Validation is identical (exact match, `http`/`https` only) and the hint's `azp` is also tried
 * after `aud`; anything that does not validate keeps the signed-out page. `msal-browser` sends neither
 * `client_id` nor `id_token_hint` on logout, so with the flag on and **no client identified** the
 * URI is accepted when it exactly matches a redirect URI registered by ANY app in the tenant. This
 * approximates Entra, which validates against the apps the session signed into; the emulator has no
 * per-session app record, so it accepts any URI registered on an app in the tenant (still exact-match,
 * admin-registered only, so not an open redirect). An empty `client_id=` counts as no client with the
 * flag on; with the flag off it is treated as given (as in #9). When a client IS identified (a `client_id`
 * param, or a hint resolving to a known app) only that client's URIs match — no fallback.
 *
 * Logout is **idempotent**: a missing/invalid session still succeeds and still clears the cookie.
 */

/** Session cookie name (shared with the #6 authorize flow). */
const SESSION_COOKIE = 'el_session';

interface LogoutContext {
  store: Store;
  config: Config;
  issuer: string;
}

type QuerySource = Record<string, unknown> | undefined;

/** Read a single string query param (first value wins for arrays). */
function getParam(source: QuerySource, key: string): string | undefined {
  if (!source) return undefined;
  const v = source[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

/**
 * Best-effort candidate `client_id`s from the unverified `id_token_hint` (signature not checked):
 * the first `aud` value, then — only when `includeAzp` — the `azp` claim. The first candidate that
 * is a known app wins.
 */
function clientIdsFromHint(idTokenHint: string | undefined, includeAzp: boolean): string[] {
  if (!idTokenHint) return [];
  try {
    const claims = decodeJwt(idTokenHint);
    const aud = claims.aud;
    const ids: unknown[] = [Array.isArray(aud) ? aud[0] : aud];
    if (includeAzp) ids.push(claims['azp']);
    return ids.filter((c): c is string => typeof c === 'string');
  } catch {
    return [];
  }
}

/** Render the signed-out confirmation page (200). */
function renderSignedOut(reply: FastifyReply, ctx: LogoutContext, returnTo?: string): void {
  void reply
    .code(200)
    .header('cache-control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(
      renderSignedOutPage({
        tenantId: ctx.config.tenantId,
        issuer: ctx.issuer,
        returnToApplicationUrl: returnTo,
      }),
    );
}

/** Handle the end-session request: clear the session, then redirect or render the signed-out page. */
function handleLogout(request: FastifyRequest, reply: FastifyReply, ctx: LogoutContext): void {
  // 1) Clear the SSO session (idempotent) + expire the cookie regardless of validity.
  const sid = request.cookies[SESSION_COOKIE];
  if (sid) ctx.store.sessions.delete(sid);
  void reply.clearCookie(SESSION_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: ctx.config.tls.enabled,
  });

  const query = request.query as QuerySource;
  const postLogoutRedirectUri = getParam(query, 'post_logout_redirect_uri');
  if (!postLogoutRedirectUri) {
    renderSignedOut(reply, ctx);
    return;
  }

  // 2) Resolve the client whose registered redirect URIs gate the post-logout URI.
  const clientIdParam = getParam(query, 'client_id');
  // Flag off: original semantics — a present `client_id` (even empty) is the client, never the hint.
  // Flag on: an empty `client_id` identifies no client, so the hint / tenant-wide rule applies.
  const explicitClientId = ctx.config.logoutRedirect ? clientIdParam || undefined : clientIdParam;
  const candidates =
    explicitClientId !== undefined
      ? [explicitClientId]
      : clientIdsFromHint(getParam(query, 'id_token_hint'), ctx.config.logoutRedirect);
  const app = candidates.map((c) => ctx.store.apps.getByAppId(c)).find((a) => a !== undefined);
  // Flag on, nothing identifies a client (no `client_id`, no resolvable hint): tenant-wide match.
  const tenantWide = ctx.config.logoutRedirect && explicitClientId === undefined && !app;
  const registered = tenantWide
    ? ctx.store.apps.findRedirectUriAnyApp(postLogoutRedirectUri) !== undefined
    : app &&
      ctx.store.apps.listRedirectUris(app.appId).some((r) => r.uri === postLogoutRedirectUri);
  if (!registered) {
    renderSignedOut(reply, ctx);
    return;
  }

  // 3) Validated: keep the signed-out page, but offer a return link (echoing `state` if provided).
  const target = new URL(postLogoutRedirectUri);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    renderSignedOut(reply, ctx);
    return;
  }
  const state = getParam(query, 'state');
  if (state !== undefined) target.searchParams.append('state', state);
  if (ctx.config.logoutRedirect) {
    void reply.code(302).header('cache-control', 'no-store').redirect(target.toString());
    return;
  }
  renderSignedOut(reply, ctx, target.toString());
}

/**
 * Register the real `/logout` GET handler (replacing the reserved `501` stub). The tenant guard
 * keeps an unknown tenant as a JSON `400 invalid_request` (locked routing contract).
 */
export function registerLogoutRoute(app: FastifyInstance): void {
  const ctx: LogoutContext = {
    store: app.store,
    config: app.config,
    issuer: buildIssuer(app.config),
  };
  const guard = { preHandler: tenantGuard('oauth') };

  app.get(
    tenantRoute(TENANT_ENDPOINTS.logout),
    guard,
    (request: FastifyRequest, reply: FastifyReply): void => {
      handleLogout(request, reply, ctx);
    },
  );
}
