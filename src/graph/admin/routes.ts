import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../../config/schema.js';
import type { AppRegistration } from '../../store/types.js';
import type { AccessTokenClaims } from '../../tokens/claims.js';
import { authenticateGraph } from '../auth.js';
import { GraphMessages, sendGraphError } from '../errors.js';
import {
  firstValue,
  odataContext,
  selectedProperties,
  sendCollection,
  type GraphDeps,
} from '../handlers.js';
import { FilterError } from '../filter.js';
import { parseAppFilter } from './appFilter.js';
import { GraphPermissions, hasGraphPermission, isAppOnly } from './permissions.js';
import {
  FLOW_TYPE,
  applicationObjectId,
  flowIncludeApplicationsContext,
  listAppRegistrations,
  servicePrincipalObjectId,
  toCustomAuthenticationExtensions,
  toExtensionProperties,
  toGraphApplication,
  toGraphFlow,
  toGraphOrganization,
  toGraphServicePrincipal,
  toIdentityProviders,
} from './shapes.js';

/**
 * Read-only Graph surface of the directory objects External ID apps and provisioning scripts call:
 * `/applications`, `/servicePrincipals`, `/applications/{id}/extensionProperties`,
 * `/directoryObjects/getAvailableExtensionProperties`, `/identity/authenticationEventsFlows`,
 * `/identity/identityProviders`, `/identity/customAuthenticationExtensions` and `/organization`.
 * Always on, like the other Graph reads; each route authenticates the Graph token (401) and checks
 * the permission Learn documents for the operation (403, see {@link GraphPermissions}).
 */

type Json = Record<string, unknown>;
type Query = Record<string, string | string[] | undefined>;

/** Keep `id` and the properties `$select` names (case-insensitive); everything when none is named. */
function applySelect(request: FastifyRequest, item: Json): Json {
  const select = selectedProperties(request);
  if (select.size === 0) return item;
  return Object.fromEntries(
    Object.entries(item).filter(
      ([key]) => key === 'id' || key.startsWith('@odata') || select.has(key.toLowerCase()),
    ),
  );
}

/** `appId='…'` of `/applications(appId='…')`. */
function appIdKey(raw: string): string | undefined {
  return /^appId\s*=\s*'([^']*)'$/i.exec(raw)?.[1];
}

export function registerGraphAdminReads(graph: FastifyInstance, root: FastifyInstance): void {
  const deps: GraphDeps = {
    store: root.store,
    tokenService: root.tokenService,
    config: root.config,
  };
  const { store, config } = deps;

  /** Authenticate and check one of `allowed`; `undefined` when a response was already sent. */
  async function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    allowed: readonly string[],
  ): Promise<AccessTokenClaims | undefined> {
    const claims = await authenticateGraph(deps, request, reply);
    if (!claims) return undefined;
    if (!hasGraphPermission(claims, allowed)) {
      sendGraphError(
        request,
        reply,
        403,
        'Authorization_RequestDenied',
        GraphMessages.insufficientPrivileges,
      );
      return undefined;
    }
    return claims;
  }

  const notFound = (request: FastifyRequest, reply: FastifyReply, id: string): void =>
    sendGraphError(request, reply, 404, 'Request_ResourceNotFound', GraphMessages.notFound(id));

  const sendEntity = (reply: FastifyReply, contextSuffix: string, body: Json): void => {
    void reply
      .code(200)
      .type('application/json')
      .send({ '@odata.context': odataContext(config, contextSuffix), ...body });
  };

  /** Send a whole (small) collection through the shared paging, applying `$select`. */
  const sendItems = (
    request: FastifyRequest,
    reply: FastifyReply,
    contextSuffix: string,
    items: Json[],
  ): void =>
    sendCollection(request, reply, config, contextSuffix, items.length, (skip, top) =>
      items.slice(skip, skip + top).map((item) => applySelect(request, item)),
    );

  // --- applications and service principals -------------------------------------------------------

  type AppKind = 'applications' | 'servicePrincipals';
  const kinds: Record<
    AppKind,
    { objectId: (c: Config, appId: string) => string; shape: (a: AppRegistration) => Json }
  > = {
    applications: {
      objectId: applicationObjectId,
      shape: (a) => toGraphApplication(store, config, a),
    },
    servicePrincipals: {
      objectId: servicePrincipalObjectId,
      shape: (a) => toGraphServicePrincipal(store, config, a),
    },
  };

  for (const kind of Object.keys(kinds) as AppKind[]) {
    const { objectId, shape } = kinds[kind];
    const byObjectId = (id: string): AppRegistration | undefined =>
      listAppRegistrations(store, config).find(
        (a) => objectId(config, a.appId).toLowerCase() === id.toLowerCase(),
      );

    graph.get(`/v1.0/${kind}`, async (request, reply) => {
      if (!(await authorize(request, reply, GraphPermissions.applications))) return;
      let apps = listAppRegistrations(store, config);
      const rawFilter = firstValue((request.query as Query)['$filter']);
      if (rawFilter !== undefined && rawFilter.trim() !== '') {
        try {
          const predicate = parseAppFilter(rawFilter, (a) => objectId(config, a.appId));
          apps = apps.filter(predicate);
        } catch (err) {
          if (!(err instanceof FilterError)) throw err;
          if (err.kind === 'unsupported') {
            sendGraphError(request, reply, 400, 'Request_UnsupportedQuery', 'Unsupported Query.');
          } else {
            sendGraphError(
              request,
              reply,
              400,
              'BadRequest',
              `Invalid filter clause: ${err.message}`,
            );
          }
          return;
        }
      }
      sendItems(request, reply, kind, apps.map(shape));
    });

    graph.get(`/v1.0/${kind}/:id`, async (request, reply) => {
      if (!(await authorize(request, reply, GraphPermissions.applications))) return;
      const id = (request.params as { id: string }).id;
      const app = byObjectId(id);
      if (!app) return notFound(request, reply, id);
      sendEntity(reply, `${kind}/$entity`, applySelect(request, shape(app)));
    });

    // `/applications(appId='{appId}')` alternate key (the quotes may arrive percent-encoded). Fastify
    // cannot express the parentheses as a parameter, so a wildcard route unwraps `(<key>)`.
    graph.get(`/v1.0/${kind}*`, async (request, reply) => {
      const wildcard = (request.params as { '*': string })['*'];
      const keyed = /^\((.*)\)$/.exec(wildcard);
      if (!keyed) return reply.callNotFound();
      if (!(await authorize(request, reply, GraphPermissions.applications))) return;
      const key = keyed[1] as string;
      const appId = appIdKey(key);
      if (appId === undefined) {
        sendGraphError(request, reply, 400, 'BadRequest', `Invalid key '${key}'.`);
        return;
      }
      const app = listAppRegistrations(store, config).find(
        (a) => a.appId.toLowerCase() === appId.toLowerCase(),
      );
      if (!app) return notFound(request, reply, appId);
      sendEntity(reply, `${kind}/$entity`, applySelect(request, shape(app)));
    });
  }

  /** The `extensionProperty` objects of the extensions app; any other application has none. */
  const extensionPropertiesOf = (app: AppRegistration): Json[] =>
    app.appId.toLowerCase() === config.directory?.extensionAppId
      ? toExtensionProperties(config)
      : [];

  graph.get('/v1.0/applications/:id/extensionProperties', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.applications))) return;
    const id = (request.params as { id: string }).id;
    const app = listAppRegistrations(store, config).find(
      (a) => applicationObjectId(config, a.appId).toLowerCase() === id.toLowerCase(),
    );
    if (!app) return notFound(request, reply, id);
    sendItems(
      request,
      reply,
      `applications('${applicationObjectId(config, app.appId)}')/extensionProperties`,
      extensionPropertiesOf(app),
    );
  });

  // Action (POST, but a read): all extension properties the tenant's apps expose.
  graph.post('/v1.0/directoryObjects/getAvailableExtensionProperties', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.applications))) return;
    sendItems(request, reply, 'directoryObjects', toExtensionProperties(config));
  });

  // --- authentication events flows ---------------------------------------------------------------

  const flows = () => config.directory?.userFlows ?? [];
  const FLOWS = 'identity/authenticationEventsFlows';

  graph.get('/v1.0/identity/authenticationEventsFlows', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.eventListeners))) return;
    sendItems(
      request,
      reply,
      FLOWS,
      flows().map((f) => toGraphFlow(config, f)),
    );
  });

  graph.get('/v1.0/identity/authenticationEventsFlows/:id', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.eventListeners))) return;
    const id = (request.params as { id: string }).id;
    const flow = flows().find((f) => f.id === id);
    if (!flow) return notFound(request, reply, id);
    sendEntity(reply, `${FLOWS}/$entity`, applySelect(request, toGraphFlow(config, flow)));
  });

  for (const prefix of ['', `/${FLOW_TYPE}`]) {
    graph.get(
      `/v1.0/identity/authenticationEventsFlows/:id${prefix}/conditions/applications/includeApplications`,
      async (request, reply) => {
        if (!(await authorize(request, reply, GraphPermissions.eventListeners))) return;
        const id = (request.params as { id: string }).id;
        const flow = flows().find((f) => f.id === id);
        if (!flow) return notFound(request, reply, id);
        void reply
          .code(200)
          .type('application/json')
          .send({
            '@odata.context': flowIncludeApplicationsContext(config, flow.id),
            value: flow.applications.map((appId) => ({ appId })),
          });
      },
    );
  }

  // --- identity providers and custom authentication extensions -----------------------------------

  graph.get('/v1.0/identity/identityProviders', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.identityProviders))) return;
    sendItems(request, reply, 'identity/identityProviders', toIdentityProviders(config));
  });

  graph.get('/v1.0/identity/customAuthenticationExtensions', async (request, reply) => {
    if (!(await authorize(request, reply, GraphPermissions.customAuthenticationExtensions))) {
      return;
    }
    sendItems(
      request,
      reply,
      'identity/customAuthenticationExtensions',
      toCustomAuthenticationExtensions(config),
    );
  });

  // --- organization ------------------------------------------------------------------------------

  /** A delegated token with only `User.Read` reads the limited organization (Learn). */
  async function organizationFor(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<Json | undefined> {
    const claims = await authorize(request, reply, [
      ...GraphPermissions.organization,
      ...GraphPermissions.organizationLimited,
    ]);
    if (!claims) return undefined;
    const full = isAppOnly(claims) || hasGraphPermission(claims, GraphPermissions.organization);
    return toGraphOrganization(store, config, !full);
  }

  graph.get('/v1.0/organization', async (request, reply) => {
    const org = await organizationFor(request, reply);
    if (org) sendItems(request, reply, 'organization', [org]);
  });

  graph.get('/v1.0/organization/:id', async (request, reply) => {
    const org = await organizationFor(request, reply);
    if (!org) return;
    const id = (request.params as { id: string }).id;
    if (id.toLowerCase() !== config.tenantId.toLowerCase()) return notFound(request, reply, id);
    sendEntity(reply, 'organization/$entity', applySelect(request, org));
  });
}
