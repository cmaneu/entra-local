import { afterEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { DiscoveryMetadata } from '../../src/identity/metadata.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/** External ID authority addressing: domain-form tenant segments and the CIAM discovery extras. */

let ctx: TestApp;
afterEach(async () => {
  await ctx?.close();
});

const directory = parseDirectory(
  { version: 1, tenant: { domain: 'Contoso.onmicrosoft.com' } },
  'test-directory.json',
);

const discoveryUrl = (tenant: string): string => `/${tenant}/v2.0/.well-known/openid-configuration`;

describe('tenant domain aliases', () => {
  it('accepts the tenant domain and <subdomain>.onmicrosoft.com when the directory has a domain', async () => {
    ctx = await buildTestApp({ seedFile: 'test-directory.json', directory });
    const bodies: string[] = [];
    for (const tenant of [
      TEST_TENANT_ID,
      'Contoso.onmicrosoft.com',
      'contoso.onmicrosoft.com',
      'contoso.ciamlogin.com',
    ]) {
      const res = await ctx.inject({ method: 'GET', url: discoveryUrl(tenant) });
      if (tenant === 'contoso.ciamlogin.com') {
        expect(res.statusCode, tenant).toBe(404);
        continue;
      }
      expect(res.statusCode, tenant).toBe(200);
      bodies.push(res.body);
    }
    // Same document, GUID-form issuer, whatever the alias.
    expect(new Set(bodies).size).toBe(1);
    expect((JSON.parse(bodies[0]!) as DiscoveryMetadata).issuer).toBe(ctx.config.issuer);
    const jwks = await ctx.inject({
      method: 'GET',
      url: '/contoso.onmicrosoft.com/discovery/v2.0/keys',
    });
    expect(jwks.statusCode).toBe(200);
  });

  it('does not accept domain forms without a directory domain', async () => {
    ctx = await buildTestApp();
    const res = await ctx.inject({ method: 'GET', url: discoveryUrl('contoso.onmicrosoft.com') });
    expect(res.statusCode).toBe(404);
  });
});

describe('External ID discovery fields', () => {
  it('adds the CIAM fields when the issuer is on ciamlogin.com', async () => {
    ctx = await buildTestApp({
      issuer: `https://${TEST_TENANT_ID}.ciamlogin.com/${TEST_TENANT_ID}/v2.0`,
    });
    const doc = (
      await ctx.inject({ method: 'GET', url: discoveryUrl(TEST_TENANT_ID) })
    ).json() as DiscoveryMetadata;
    expect(doc).toMatchObject({
      request_uri_parameter_supported: false,
      http_logout_supported: true,
      frontchannel_logout_supported: true,
      cloud_instance_name: 'microsoftonline.com',
      cloud_graph_host_name: 'graph.windows.net',
      msgraph_host: 'graph.microsoft.com',
      rbac_url: 'https://pas.windows.net',
    });
    expect(doc.kerberos_endpoint).toMatch(new RegExp(`/${TEST_TENANT_ID}/kerberos$`));
    expect(doc.tenant_region_scope).toBeTypeOf('string');
  });

  it('leaves the default document without them', async () => {
    ctx = await buildTestApp();
    const doc = (
      await ctx.inject({ method: 'GET', url: discoveryUrl(TEST_TENANT_ID) })
    ).json() as Record<string, unknown>;
    for (const key of ['cloud_instance_name', 'msgraph_host', 'kerberos_endpoint', 'rbac_url']) {
      expect(doc, key).not.toHaveProperty(key);
    }
  });
});
