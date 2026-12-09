import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { graphMetadataContextUrl } from '../http/pathmap.js';
import type { User } from '../store/types.js';
import { createBatchHandler } from './batch.js';
import { authenticateGraph, canWriteUsers } from './auth.js';
import { GraphMessages, graphErrorHandler, sendGraphError } from './errors.js';
import { toGraphUser, type GraphDeps } from './handlers.js';
import {
  createGraphUser,
  deleteGraphUser,
  findGraphUser,
  parseUserCreate,
  parseUserPatch,
  purgeDeletedItem,
  revokeUserSessions,
  updateGraphUser,
  type WriteFailure,
} from './userWrites.js';

/**
 * Microsoft Graph user writes (`GRAPH_WRITES`), registered inside the `/graph` plugin:
 * `POST /v1.0/users`, `PATCH|DELETE /v1.0/users/{id}`, `POST /v1.0/users/{id}/revokeSignInSessions`
 * and `DELETE /v1.0/directory/deletedItems/{id}`. Every route authenticates the Graph token
 * (401) and checks that it may write (403), then maps a {@link WriteFailure} to a Graph error.
 */
export function createGraphWritesPlugin(root: FastifyInstance): FastifyPluginCallback {
  const deps: GraphDeps = {
    store: root.store,
    tokenService: root.tokenService,
    config: root.config,
  };
  const { store, config } = deps;

  return (graph, _opts, done) => {
    graph.setErrorHandler(graphErrorHandler);

    // An empty JSON body is "no body" (a POST action without content, or an empty create body that
    // the handler reports as an empty payload); malformed JSON stays a 400.
    graph.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (_request, raw, parseDone) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        if (text.trim() === '') {
          parseDone(null, undefined);
          return;
        }
        try {
          parseDone(null, JSON.parse(text) as unknown);
        } catch {
          parseDone(
            Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 }),
            undefined,
          );
        }
      },
    );

    /** Authenticate and authorize a write; `false` when a response was already sent. */
    async function authorize(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
      const claims = await authenticateGraph(deps, request, reply);
      if (!claims) return false;
      if (!canWriteUsers(claims)) {
        sendGraphError(
          request,
          reply,
          403,
          'Authorization_RequestDenied',
          GraphMessages.insufficientPrivileges,
        );
        return false;
      }
      return true;
    }

    const sendFailure = (request: FastifyRequest, reply: FastifyReply, f: WriteFailure): void =>
      sendGraphError(request, reply, f.status, f.code, f.message);

    const notFound = (request: FastifyRequest, reply: FastifyReply, id: string): void =>
      sendGraphError(request, reply, 404, 'Request_ResourceNotFound', GraphMessages.notFound(id));

    /** Authorize a write on the `:id` user and resolve it; `undefined` when a response was sent. */
    async function authorizeUser(
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<User | undefined> {
      if (!(await authorize(request, reply))) return undefined;
      const id = (request.params as { id: string }).id;
      const user = findGraphUser(store, id);
      if (!user) notFound(request, reply, id);
      return user;
    }

    graph.post('/v1.0/users', async (request, reply) => {
      if (!(await authorize(request, reply))) return;
      const parsed = parseUserCreate(config, request.body);
      if (!parsed.ok) return sendFailure(request, reply, parsed.failure);
      const created = createGraphUser(store, config, parsed.value);
      if (!created.ok) return sendFailure(request, reply, created.failure);
      void reply
        .code(201)
        .type('application/json')
        .send(toGraphUser(created.value, graphMetadataContextUrl(config, 'users/$entity')));
    });

    graph.patch('/v1.0/users/:id', async (request, reply) => {
      const user = await authorizeUser(request, reply);
      if (!user) return;
      const parsed = parseUserPatch(config, request.body);
      if (!parsed.ok) return sendFailure(request, reply, parsed.failure);
      const updated = updateGraphUser(store, user, parsed.value);
      if (!updated.ok) return sendFailure(request, reply, updated.failure);
      void reply.code(204).send();
    });

    graph.delete('/v1.0/users/:id', async (request, reply) => {
      const user = await authorizeUser(request, reply);
      if (!user) return;
      deleteGraphUser(store, user);
      void reply.code(204).send();
    });

    graph.delete('/v1.0/directory/deletedItems/:id', async (request, reply) => {
      if (!(await authorize(request, reply))) return;
      const id = (request.params as { id: string }).id;
      if (!purgeDeletedItem(store, id)) return notFound(request, reply, id);
      void reply.code(204).send();
    });

    graph.post('/v1.0/users/:id/revokeSignInSessions', async (request, reply) => {
      const user = await authorizeUser(request, reply);
      if (!user) return;
      revokeUserSessions(store, user.id);
      void reply
        .code(200)
        .type('application/json')
        .send({ '@odata.context': graphMetadataContextUrl(config, 'Edm.Boolean'), value: true });
    });

    graph.post('/v1.0/$batch', createBatchHandler(root, deps));

    done();
  };
}
