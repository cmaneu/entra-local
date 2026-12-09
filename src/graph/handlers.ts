import type { FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { Config } from '../config/schema.js';
import { extensionName } from '../identity/userFlows.js';
import { graphMetadataContextUrl, graphPublicUrl } from '../http/pathmap.js';
import type { Group, User } from '../store/types.js';
import type { Store } from '../store/store.js';
import type { TokenService } from '../tokens/service.js';
import { authenticateGraph } from './auth.js';
import { sendGraphError } from './errors.js';
import { FilterError, parseUserFilter } from './filter.js';

/**
 * Minimal read-only Microsoft Graph (feature #10): `GET /graph/v1.0/{me,users,users/{id},groups,
 * groups/{id},groups/{id}/members}`. Replaces the reserved `501` stubs. Every endpoint validates the
 * caller's Bearer access token via the #5 token service against the live JWKS/issuer, requiring the
 * Graph audience (`GRAPH_RESOURCE_ID`) and accepting the emulator's `ver:"2.0"` tokens. This is where
 * the mint→consume loop closes: a token minted by #5/#6/#8 is consumed here.
 *
 * Authorization model (owned by this feature's spec): possession of a valid Graph-audience token is
 * sufficient — no fine-grained Graph scope/role enforcement in MVP. `/me` additionally requires a
 * delegated (user) token carrying `oid`; an app-only token → 403. Responses are Graph-shaped
 * (`@odata.context` derived from the Graph origin, collections in `value[]`, OData offset paging via
 * `@odata.nextLink`). Errors use the Graph error body `{ error: { code, message } }` (distinct from
 * the OAuth surface), never SPA HTML.
 */

export interface GraphDeps {
  store: Store;
  tokenService: TokenService;
  config: Config;
}

/** Graph `microsoft.graph.user` subset returned by this emulator. */
interface GraphUser {
  '@odata.context'?: string;
  id: string;
  displayName: string;
  userPrincipalName: string;
  mail: string | null;
  givenName: string | null;
  surname: string | null;
  accountEnabled: boolean;
  /** Only when `$select` names `identities`. */
  identities?: { signInType: string; issuer: string; issuerAssignedId: string }[];
  /** `extension_<appId>_<Name>` values, only when `$select` names them. */
  [extension: `extension_${string}`]: string | boolean | number;
}

/** Graph `microsoft.graph.group` subset returned by this emulator. */
interface GraphGroup {
  '@odata.context'?: string;
  id: string;
  displayName: string;
  description: string | null;
  mailEnabled: boolean;
  securityEnabled: boolean;
}

/** Default page size and hard cap for `$top` (mirrors real Graph defaults). */
const DEFAULT_TOP = 100;
const MAX_TOP = 999;

/** Build a `@odata.context` URL on the Graph base for the given `$metadata#<suffix>`. */
export function odataContext(config: Config, suffix: string): string {
  return graphMetadataContextUrl(config, suffix);
}

/** The lower-cased property names a request's `$select` names. */
export function selectedProperties(request: FastifyRequest): Set<string> {
  const raw = firstValue(
    (request.query as Record<string, string | string[] | undefined>)['$select'],
  );
  return new Set(
    (raw ?? '')
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p !== ''),
  );
}

/** Map a store user to the curated Graph user shape (optionally with the `$entity` context). */
export function toGraphUser(user: User, context?: string): GraphUser {
  return {
    ...(context !== undefined ? { '@odata.context': context } : {}),
    id: user.id,
    displayName: user.displayName,
    userPrincipalName: user.userPrincipalName,
    mail: user.mail,
    givenName: user.givenName,
    surname: user.surname,
    accountEnabled: user.accountEnabled,
  };
}

/** Map a store group to the curated Graph group shape (optionally with the `$entity` context). */
function toGraphGroup(group: Group, context?: string): GraphGroup {
  return {
    ...(context !== undefined ? { '@odata.context': context } : {}),
    id: group.id,
    displayName: group.displayName,
    description: group.description,
    mailEnabled: false,
    securityEnabled: true,
  };
}

/** Read a single query value (first element when Fastify parsed a repeated key as an array). */
export function firstValue(raw: string | string[] | undefined): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Parse `$top`: a positive integer clamped to `[1, MAX_TOP]`; invalid/absent → `DEFAULT_TOP`. */
function parseTop(raw: string | string[] | undefined): number {
  const n = Number(firstValue(raw));
  if (!Number.isInteger(n) || n < 1) return DEFAULT_TOP;
  return Math.min(n, MAX_TOP);
}

/** Parse `$skiptoken` (opaque emulator integer offset): a non-negative integer; invalid → `0`. */
function parseSkip(raw: string | string[] | undefined): number {
  const n = Number(firstValue(raw));
  if (!Number.isInteger(n) || n < 0) return 0;
  return n;
}

/**
 * Build the `@odata.nextLink` for the next page. Preserves *all* of the caller's original query
 * parameters (notably `$top`, so the page size is stable across continuations) and overrides only
 * `$skiptoken`. `$`-prefixed OData keys are kept literal (only values are percent-encoded).
 */
function buildNextLink(request: FastifyRequest, config: Config, nextSkip: number): string {
  const path = request.url.split('?')[0] ?? request.url;
  const query = request.query as Record<string, string | string[] | undefined>;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (key === '$skiptoken' || value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) parts.push(`${key}=${encodeURIComponent(String(v))}`);
  }
  parts.push(`$skiptoken=${nextSkip}`);
  return `${graphPublicUrl(config, path)}?${parts.join('&')}`;
}

/** Emit an OData collection envelope with `value[]` and a `@odata.nextLink` only when more remain. */
export function sendCollection<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  config: Config,
  contextSuffix: string,
  total: number,
  getPage: (skip: number, top: number) => T[],
): void {
  const top = parseTop((request.query as Record<string, string | string[] | undefined>)['$top']);
  const skip = parseSkip(
    (request.query as Record<string, string | string[] | undefined>)['$skiptoken'],
  );
  const value = getPage(skip, top);
  const body: { '@odata.context': string; value: T[]; '@odata.nextLink'?: string } = {
    '@odata.context': odataContext(config, contextSuffix),
    value,
  };
  if (skip + top < total) {
    body['@odata.nextLink'] = buildNextLink(request, config, skip + top);
  }
  void reply.code(200).type('application/json').send(body);
}

/** The bound Graph route handlers, ready to register under the `/graph` plugin. */
export interface GraphHandlers {
  me: RouteHandlerMethod;
  meMemberOf: RouteHandlerMethod;
  listUsers: RouteHandlerMethod;
  getUser: RouteHandlerMethod;
  getUserMemberOf: RouteHandlerMethod;
  listGroups: RouteHandlerMethod;
  getGroup: RouteHandlerMethod;
  listGroupMembers: RouteHandlerMethod;
}

/** Build the Graph handlers bound to the store, token service and config. */
export function createGraphHandlers(deps: GraphDeps): GraphHandlers {
  const { store, config } = deps;

  /**
   * Graph shape of `user` for this request: the fixed default shape, plus `identities` and
   * `extension_*` properties only when `$select` names them.
   */
  function userShape(request: FastifyRequest, user: User, context?: string): GraphUser {
    const out = toGraphUser(user, context);
    const select = selectedProperties(request);
    if (select.has('identities')) out.identities = store.users.listIdentities(user.id);
    for (const [name, value] of Object.entries(user.customAttributes)) {
      const wire = extensionName(config, name);
      if (wire !== undefined && select.has(wire.toLowerCase())) {
        out[wire as `extension_${string}`] = value;
      }
    }
    return out;
  }

  return {
    async me(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      if (claims.oid == null || claims.oid === '') {
        sendGraphError(
          request,
          reply,
          403,
          'Authorization_RequestDenied',
          '/me requires a delegated user token.',
        );
        return;
      }
      const user = store.users.getById(claims.oid);
      if (!user) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          'The signed-in user was not found.',
        );
        return;
      }
      void reply
        .code(200)
        .type('application/json')
        .send(userShape(request, user, odataContext(config, 'users/$entity')));
    },

    async meMemberOf(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      if (claims.oid == null || claims.oid === '') {
        sendGraphError(
          request,
          reply,
          403,
          'Authorization_RequestDenied',
          '/me/memberOf requires a delegated user token.',
        );
        return;
      }
      if (!store.users.getById(claims.oid)) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          'The signed-in user was not found.',
        );
        return;
      }
      const groups = store.groups.listGroupsForUser(claims.oid);
      sendCollection(request, reply, config, 'directoryObjects', groups.length, (skip, top) =>
        groups.slice(skip, skip + top).map((g) => toGraphGroup(g)),
      );
    },

    async listUsers(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      const rawFilter = firstValue(
        (request.query as Record<string, string | string[] | undefined>)['$filter'],
      );
      if (rawFilter === undefined || rawFilter.trim() === '') {
        sendCollection(request, reply, config, 'users', store.users.count(), (skip, top) =>
          store.users.list({ skip, top }).map((u) => userShape(request, u)),
        );
        return;
      }
      let matches: User[];
      try {
        const predicate = parseUserFilter(config, rawFilter);
        // In memory over the whole directory (an emulator-sized list) so paging stays correct.
        matches = store.users.list({ skip: 0, top: store.users.count() }).filter((user) => {
          let identities: ReturnType<typeof store.users.listIdentities> | undefined;
          return predicate({
            user,
            identities: () => (identities ??= store.users.listIdentities(user.id)),
          });
        });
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
      sendCollection(request, reply, config, 'users', matches.length, (skip, top) =>
        matches.slice(skip, skip + top).map((u) => userShape(request, u)),
      );
    },

    async getUser(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      const id = (request.params as { id: string }).id;
      const user = store.users.getById(id) ?? store.users.getByUpn(id);
      if (!user) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          `No user matches the identifier '${id}'.`,
        );
        return;
      }
      void reply
        .code(200)
        .type('application/json')
        .send(userShape(request, user, odataContext(config, 'users/$entity')));
    },

    async getUserMemberOf(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      const id = (request.params as { id: string }).id;
      const user = store.users.getById(id) ?? store.users.getByUpn(id);
      if (!user) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          `No user matches the identifier '${id}'.`,
        );
        return;
      }
      const groups = store.groups.listGroupsForUser(user.id);
      sendCollection(request, reply, config, 'directoryObjects', groups.length, (skip, top) =>
        groups.slice(skip, skip + top).map((g) => toGraphGroup(g)),
      );
    },

    async listGroups(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      sendCollection(request, reply, config, 'groups', store.groups.count(), (skip, top) =>
        store.groups.list({ skip, top }).map((g) => toGraphGroup(g)),
      );
    },

    async getGroup(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      const id = (request.params as { id: string }).id;
      const group = store.groups.getById(id);
      if (!group) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          `No group matches the identifier '${id}'.`,
        );
        return;
      }
      void reply
        .code(200)
        .type('application/json')
        .send(toGraphGroup(group, odataContext(config, 'groups/$entity')));
    },

    async listGroupMembers(request, reply) {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return;
      const id = (request.params as { id: string }).id;
      if (!store.groups.getById(id)) {
        sendGraphError(
          request,
          reply,
          404,
          'Request_ResourceNotFound',
          `No group matches the identifier '${id}'.`,
        );
        return;
      }
      const members = store.groups.listMembers(id);
      sendCollection(request, reply, config, 'directoryObjects', members.length, (skip, top) =>
        members.slice(skip, skip + top).map((u) => userShape(request, u)),
      );
    },
  };
}
