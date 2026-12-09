import type { FastifyInstance, FastifyRequest } from 'fastify';
import { outboxQuerySchema } from './schemas.js';

/**
 * `GET /admin/api/outbox[?to=]`: the verification codes the emulator "sent" (newest first, last 100,
 * in memory only). Registered whether or not native authentication is on: the hosted sign-up and
 * password-reset flows use the same code-delivery seam.
 */
export function registerOutboxRoutes(app: FastifyInstance): void {
  const { codeDelivery } = app;

  app.get('/api/outbox', (request: FastifyRequest) => {
    const { to } = outboxQuerySchema.parse(request.query);
    return { value: codeDelivery.outbox({ to }) };
  });
}
