import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Config } from './config/schema.js';
import { errorHandler } from './http/errors.js';
import { createHostRouter, enforceHostRouting } from './http/hostRouting.js';
import { registerGraphRoutes, registerHealth } from './http/plugins.js';
import { registerSpaFallback } from './http/spaFallback.js';
import { registerAdminApi } from './admin/plugin.js';
import { createCodeDelivery, type CodeSender } from './identity/codeDelivery.js';
import {
  announceAttributeCollectionCallout,
  createAttributeCollectionCallout,
} from './identity/attributeCollectionCallout.js';
import { announceOtpCallout, createOtpCalloutSender } from './identity/otpCallout.js';
import { registerDiscoveryRoute } from './identity/discovery.js';
import { registerOAuthRoutes } from './identity/oauth.js';
import type { NewSigningKey } from './store/types.js';
import { registerStore } from './store/plugin.js';
import { registerTokens } from './tokens/jwks.js';
import { registerTokenService } from './tokens/service.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The validated, frozen, canonical configuration (single source of truth). */
    config: Config;
  }
}

export interface BuildAppOptions {
  /** TLS material; when present the Fastify instance serves HTTPS. */
  https?: { key: string; cert: string };
  /**
   * Pre-seed a fixed signing key before the ensure-active-key bootstrap runs. When set, the
   * bootstrap reuses it instead of generating a random key — used by the test harness for
   * byte-reproducible JWKS/token output. Unused in production.
   */
  signingKey?: NewSigningKey;
  /** Replace the default (simulated) verification-code sender; used by tests and integrations. */
  codeSender?: CodeSender;
}

/**
 * Build a fully-wired Fastify instance for the given config. Injectable via `app.inject(...)`
 * (used by the integration test harness) and reused by `createServer` for real listening.
 *
 * Registration order: config decorator → error handler → body/cookie/CORS plugins → store (DB +
 * migrations + seed) → tokens (signing-key bootstrap + JWKS) → token service (#5) → health →
 * reserved tenant stubs → discovery (#4) → OAuth flow (#6 authorize/token) → graph plugin → admin
 * plugin → SPA fallback (global not-found handler).
 */
export async function buildApp(
  config: Config,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const router = createHostRouter(config);
  const serverOptions: FastifyServerOptions = {
    logger: { level: config.logLevel },
    disableRequestLogging: config.logLevel === 'silent',
    requestIdHeader: 'x-request-id',
    requestIdLogLabel: 'reqId',
    // Pre-routing rewrite: on a dedicated Graph host, re-add the `/graph` prefix that the
    // root-level Graph paths (`/v1.0/*`, `/oidc/userinfo`) drop, so registered routes still match.
    rewriteUrl: (req) => router.rewriteUrl(req.url ?? '/', req.headers.host),
  };
  if (options.https) {
    (serverOptions as Record<string, unknown>).https = options.https;
  }

  const app = Fastify(serverOptions);

  app.decorate('config', config);
  app.setErrorHandler(errorHandler);

  // Body/cookie/CORS plugins required by the OAuth flow (#6): form-encoded `/authorize` + `/token`
  // bodies, the SSO session cookie, and permissive CORS so a real browser-based MSAL SPA can call
  // the token/discovery/JWKS endpoints cross-origin (reflects the request Origin; dev-tool scope).
  await app.register(formbody);
  await app.register(cookie);
  await app.register(cors, {
    origin: true,
    credentials: true,
    maxAge: 3600,
    // Entra's trace headers: browser clients (native auth SDKs) read them cross-origin.
    exposedHeaders: ['x-ms-request-id', 'client-request-id'],
  });

  // Confine each typed host (`login.`/`portal.`/`graph.`) to its slice of the path map; the
  // legacy `localhost`/`127.0.0.1` compat host (and the collapsed single-origin config) serves
  // everything. Registered after CORS so browser preflight is handled first.
  enforceHostRouting(app, router, config);

  registerStore(app);

  // Optional deterministic key seed (test harness): insert before the bootstrap so it is reused.
  // Requires the tenant FK row; skip on an unseeded DB (the bootstrap is likewise deferred).
  if (options.signingKey && app.store.tenants.get(config.tenantId) !== undefined) {
    app.store.signingKeys.insert(options.signingKey);
  }
  await registerTokens(app);
  registerTokenService(app);
  const calloutLog = {
    info: (message: string): void => app.log.info(message),
    warn: (message: string): void => app.log.warn(message),
    error: (message: string): void => app.log.error(message),
  };
  const otpCallout = config.otpSendCallout;
  if (otpCallout && !options.codeSender) announceOtpCallout(otpCallout, app.store, calloutLog);
  app.decorate(
    'codeDelivery',
    createCodeDelivery({
      log: (message) => app.log.info(message),
      warn: (message) => app.log.warn(message),
      sender:
        options.codeSender ??
        (otpCallout
          ? createOtpCalloutSender({
              config,
              store: app.store,
              mintToken: (audience) => app.tokenService.mintCustomExtensionToken({ audience }),
              log: calloutLog,
            })
          : undefined),
    }),
  );

  const attributeCollection = config.attributeCollectionCallout;
  if (attributeCollection) {
    announceAttributeCollectionCallout(attributeCollection, app.store, calloutLog);
  }
  app.decorate(
    'attributeCollection',
    attributeCollection
      ? createAttributeCollectionCallout({
          config,
          store: app.store,
          mintToken: (audience) => app.tokenService.mintCustomExtensionToken({ audience }),
          log: calloutLog,
        })
      : undefined,
  );

  registerHealth(app);
  registerDiscoveryRoute(app);
  registerOAuthRoutes(app);
  await registerGraphRoutes(app);
  await registerAdminApi(app);
  registerSpaFallback(app);

  await app.ready();
  return app;
}
