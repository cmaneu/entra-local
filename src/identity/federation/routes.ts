import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { tenantGuard } from '../../http/tenant.js';
import type { User } from '../../store/types.js';
import type { AuthorizeState, AuthStateSigner } from '../authState.js';
import { buildIssuer } from '../metadata.js';
import { renderErrorPage } from '../signinPage.js';
import { findOrCreateFederatedUser, profileFromInput, type FederatedProfile } from './jit.js';
import { FED_FIELDS, renderSimulatedProviderPage } from './page.js';
import { idpsForApp } from './providers.js';

/**
 * `GET|POST /{tenant}/federation/{idpId}/simulate`: the simulated social / federated provider.
 * GET shows the provider's consent screen for the signed authorize state carried in `?state=`;
 * POST picks (or types) a profile, provisions the user just in time and hands the signed-in user
 * back to `/authorize`'s completion (session, code, redirect) with the provider's `idp` claim.
 */

export interface FederationDeps {
  signer: AuthStateSigner;
  /** Finish sign-in for `user` (session + authorization code) carrying the `idp` claim value. */
  complete(
    request: FastifyRequest,
    reply: FastifyReply,
    state: AuthorizeState,
    user: User,
    idp: string,
  ): void;
}

type Params = { tenant: string; idpId: string };

function str(source: unknown, key: string): string | undefined {
  const v = (source as Record<string, unknown> | undefined)?.[key];
  return typeof v === 'string' ? v : undefined;
}

export function registerFederationRoutes(app: FastifyInstance, deps: FederationDeps): void {
  const issuer = buildIssuer(app.config);
  const guard = { preHandler: tenantGuard('oauth') };

  const fail = (reply: FastifyReply, message: string): void => {
    void reply
      .code(400)
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(
        renderErrorPage({
          title: 'Invalid request',
          message,
          tenantId: app.config.tenantId,
          issuer,
        }),
      );
  };

  /** Verify the state, re-check the app + redirect and resolve the provider the flow offers. */
  const resolve = (request: FastifyRequest, reply: FastifyReply, signed: string | undefined) => {
    const state = signed ? deps.signer.verify(signed) : undefined;
    if (!state) {
      fail(reply, 'The sign-in request could not be verified. Please restart sign-in.');
      return undefined;
    }
    const client = app.store.apps.getByAppId(state.clientId);
    const registered =
      client &&
      app.store.apps.listRedirectUris(client.appId).some((r) => r.uri === state.redirectUri);
    if (!client || !registered) {
      fail(reply, 'The application or redirect URI is no longer valid.');
      return undefined;
    }
    const { idpId } = request.params as Params;
    const idp = idpsForApp(app.config, client.appId).find(
      (d) => d.id.toLowerCase() === idpId.toLowerCase(),
    );
    if (!idp) {
      fail(reply, `Identity provider '${idpId}' is not offered to this application.`);
      return undefined;
    }
    return { state, client, idp, signed: signed as string };
  };

  const send = (reply: FastifyReply, status: number, html: string): void => {
    void reply
      .code(status)
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(html);
  };

  app.get('/:tenant/federation/:idpId/simulate', guard, (request, reply) => {
    const r = resolve(request, reply, str(request.query, 'state'));
    if (!r) return;
    const { tenant } = request.params as Params;
    send(
      reply,
      200,
      renderSimulatedProviderPage({
        tenant,
        appName: r.client.displayName,
        idp: r.idp,
        signedState: r.signed,
      }),
    );
  });

  app.post('/:tenant/federation/:idpId/simulate', guard, (request, reply) => {
    const body = request.body;
    const r = resolve(request, reply, str(body, FED_FIELDS.state));
    if (!r) return;
    const { tenant } = request.params as Params;
    const again = (error: string): void =>
      send(
        reply,
        200,
        renderSimulatedProviderPage({
          tenant,
          appName: r.client.displayName,
          idp: r.idp,
          signedState: r.signed,
          error,
        }),
      );

    let profile: FederatedProfile | undefined;
    const picked = str(body, FED_FIELDS.profile);
    if (picked) {
      profile = r.idp.profiles.find((p) => p.sub === picked);
      if (!profile) return again('That profile is not available.');
    } else {
      const email = (str(body, FED_FIELDS.email) ?? '').trim();
      if (!/^[^\s@]+@[^\s@]+$/.test(email))
        return again('Enter an email address or pick a profile.');
      profile = profileFromInput(email, str(body, FED_FIELDS.name) ?? '');
    }

    const { user } = findOrCreateFederatedUser(app.store, app.config, r.idp, profile);
    if (!user.accountEnabled) return again('This account is disabled.');
    deps.complete(request, reply, r.state, user, r.idp.issuer);
  });
}
