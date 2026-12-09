import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { initialTenantDomain } from '../config/directoryFile.js';
import type { Config } from '../config/schema.js';
import { TENANT_ALIASES } from './pathmap.js';

/**
 * Domain-form tenant aliases an External ID tenant also answers to: the directory file's
 * `tenant.domain` and its `<subdomain>.onmicrosoft.com` form (what MSAL appends to a
 * `https://<subdomain>.ciamlogin.com/` authority). Lower-cased; empty without a directory domain, so
 * default behaviour is unchanged.
 */
export function tenantDomainAliases(config: Pick<Config, 'directory'>): string[] {
  const domain = config.directory?.tenant.domain?.trim().toLowerCase();
  if (!domain) return [];
  return [...new Set([domain, initialTenantDomain(config.directory, '')])];
}

/** Build the allowlist of accepted `{tenant}` segment values for the configured tenant. */
export function tenantAllowlist(tenantId: string, domainAliases: readonly string[] = []): string[] {
  return [tenantId, ...TENANT_ALIASES, ...domainAliases];
}

/** Whether a `{tenant}` path segment is allowed for the configured tenant. */
export function isAllowedTenant(
  tenant: string,
  tenantId: string,
  domainAliases: readonly string[] = [],
): boolean {
  return tenantAllowlist(tenantId).includes(tenant) || domainAliases.includes(tenant.toLowerCase());
}

type TenantParams = { tenant?: string };

/**
 * preHandler that rejects a non-allowlisted `{tenant}` segment with a JSON error (never the
 * SPA). For OAuth endpoints the error style is `invalid_request` (400); for discovery/JWKS it
 * is a `404`. The tenant-alias *normalization* rules are owned by #4 — this only enforces the
 * allowlist so that, pre-#4, an invalid tenant yields a JSON error rather than SPA HTML.
 */
export function tenantGuard(style: 'oauth' | 'discovery'): preHandlerHookHandler {
  return function guard(
    request: FastifyRequest,
    reply: FastifyReply,
    done: (err?: Error) => void,
  ): void {
    const tenant = (request.params as TenantParams).tenant ?? '';
    const { config } = request.server;
    if (isAllowedTenant(tenant, config.tenantId, tenantDomainAliases(config))) {
      done();
      return;
    }

    if (style === 'oauth') {
      void reply
        .code(400)
        .header('cache-control', 'no-store')
        .send({
          error: 'invalid_request',
          error_description: `Unknown tenant '${tenant}'.`,
        });
    } else {
      void reply.code(404).send({
        error: { code: 'tenant_not_found', message: `Unknown tenant '${tenant}'.` },
      });
    }
  };
}
