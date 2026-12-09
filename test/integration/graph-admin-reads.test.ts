/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import {
  EXTENSIONS_APP_DISPLAY_NAME,
  applicationObjectId,
  servicePrincipalObjectId,
} from '../../src/graph/admin/shapes.js';
import {
  DOMAIN,
  EXTENSION_APP_ID,
  EXT_LOGIN,
  SPA_APP_ID,
  SPA_REDIRECT,
  SEED_USER_ID,
  T,
  WRITER_APP_ID,
  appOnlyToken,
  bootWritesApp,
  delegatedToken,
  directoryDoc,
  graphCall,
  type WritesApp,
} from '../helpers/graphWrites.js';

/** Integration tests of the read-only directory-object Graph surface (`src/graph/admin`). */

const V1 = '/graph/v1.0';
const FLOW_ID = 'signup-signin';
const API_APP_ID = 'cccccccc-2222-0000-0000-000000000003';
const OTP_URL = 'https://otp.example.test/send';
const TOKEN_URL = 'https://claims.example.test/issue';
const NO_SUCH = '00000000-0000-0000-0000-000000000000';

function doc(): Record<string, unknown> {
  const d = directoryDoc() as { apps: Record<string, unknown>[] } & Record<string, unknown>;
  d.apps.push({
    appId: API_APP_ID,
    displayName: 'Contoso API',
    appIdUri: 'api://contoso-api',
    requestedAccessTokenVersion: 2,
    redirectUris: [{ uri: 'https://api.example.test/cb', type: 'web' }],
    scopes: [{ value: 'access_as_user', adminConsentDisplayName: 'Access the API' }],
    appRoles: [{ value: 'Jobs.Run', displayName: 'Run jobs', allowedMemberTypes: ['Application'] }],
    optionalClaims: { idToken: [{ name: 'email' }], accessToken: [] },
  });
  d.userFlows = [
    {
      id: FLOW_ID,
      displayName: 'Sign up and sign in',
      applications: [SPA_APP_ID],
      attributes: ['givenName', 'Login', 'TermsAndPrivacyConsent'],
    },
  ];
  return d;
}

let ctx: WritesApp;
let token: string;

async function boot(
  overrides: Record<string, unknown> = {},
  document: Record<string, unknown> = doc(),
): Promise<void> {
  await ctx?.close();
  ctx = await bootWritesApp({
    graphWrites: false,
    directory: parseDirectory(document, 'test-directory.json'),
    otpSendCallout: { url: OTP_URL, resource: API_APP_ID, timeoutMs: 1000, maxRetries: 1 },
    tokenIssuanceCallout: {
      url: TOKEN_URL,
      resource: 'api://contoso-api',
      timeoutMs: 2000,
      maxRetries: 0,
      appIds: [],
    },
    ...overrides,
  });
  token = await appOnlyToken(ctx.app);
}

beforeEach(async () => {
  await boot();
});
afterEach(async () => {
  await ctx?.close();
});

const get = (url: string, t: string | null = token) =>
  graphCall(ctx.app, 'GET', `${V1}${url}`, t ?? undefined);
const json = (res: { json: () => unknown }) => res.json() as Record<string, any>;
const filterQuery = (path: string, f: string) => get(`${path}?$filter=${encodeURIComponent(f)}`);

describe('authorization', () => {
  const paths = [
    '/applications',
    '/servicePrincipals',
    '/identity/authenticationEventsFlows',
    '/identity/identityProviders',
    '/identity/customAuthenticationExtensions',
    '/organization',
  ];

  it.each(paths)('401 without a token: %s', async (path) => {
    const res = await get(path, null);
    expect(res.statusCode).toBe(401);
    expect(json(res).error.code).toBe('InvalidAuthenticationToken');
  });

  it('403 for a delegated token without the documented permission, 200 with it', async () => {
    const plain = await delegatedToken(ctx, SEED_USER_ID, ['openid']);
    for (const path of paths) {
      const res = await get(path, plain);
      expect(res.statusCode, path).toBe(403);
      expect(json(res).error.code).toBe('Authorization_RequestDenied');
    }
    const grants: Record<string, string> = {
      '/applications': 'Application.Read.All',
      '/servicePrincipals': 'Directory.Read.All',
      '/identity/authenticationEventsFlows': 'EventListener.Read.All',
      '/identity/identityProviders': 'IdentityProvider.Read.All',
      '/identity/customAuthenticationExtensions': 'CustomAuthenticationExtension.Read.All',
    };
    for (const [path, scope] of Object.entries(grants)) {
      const t = await delegatedToken(ctx, SEED_USER_ID, [scope]);
      expect((await get(path, t)).statusCode, path).toBe(200);
    }
  });
});

describe('applications', () => {
  it('lists registrations in Graph shape', async () => {
    const res = await get('/applications');
    expect(res.statusCode).toBe(200);
    const body = json(res);
    expect(body['@odata.context']).toContain('$metadata#applications');
    const api = body.value.find((a: any) => a.appId === API_APP_ID);
    expect(api).toMatchObject({
      id: applicationObjectId(ctx.config, API_APP_ID),
      displayName: 'Contoso API',
      identifierUris: ['api://contoso-api'],
      signInAudience: 'AzureADMyOrg',
      api: {
        requestedAccessTokenVersion: 2,
        oauth2PermissionScopes: [{ value: 'access_as_user', isEnabled: true }],
      },
      appRoles: [{ value: 'Jobs.Run', allowedMemberTypes: ['Application'] }],
      web: { redirectUris: ['https://api.example.test/cb'] },
      optionalClaims: { idToken: [{ name: 'email' }], accessToken: [] },
    });
    expect(api.id).not.toBe(API_APP_ID);
    const spa = body.value.find((a: any) => a.appId === SPA_APP_ID);
    expect(spa.spa.redirectUris).toEqual([SPA_REDIRECT]);
    expect(spa.isFallbackPublicClient).toBe(true);
    const writer = body.value.find((a: any) => a.appId === WRITER_APP_ID);
    expect(writer.passwordCredentials[0]).toMatchObject({ displayName: 'dev', secretText: null });
  });

  it('lists the synthetic b2c-extensions-app', async () => {
    const res = await filterQuery('/applications', "startswith(displayName,'b2c-extensions-app')");
    expect(res.statusCode).toBe(200);
    const value = json(res).value;
    expect(value).toHaveLength(1);
    expect(value[0]).toMatchObject({
      appId: EXTENSION_APP_ID,
      displayName: EXTENSIONS_APP_DISPLAY_NAME,
    });
  });

  it('filters by appId and displayName and combines with and', async () => {
    const q = (f: string) => filterQuery('/applications', f);
    expect(json(await q(`appId eq '${API_APP_ID.toUpperCase()}'`)).value).toHaveLength(1);
    expect(json(await q("displayName eq 'contoso api'")).value).toHaveLength(1);
    expect(
      json(await q(`displayName eq 'Contoso API' and appId eq '${SPA_APP_ID}'`)).value,
    ).toEqual([]);
    const id = applicationObjectId(ctx.config, API_APP_ID);
    expect(json(await q(`id eq '${id}'`)).value).toHaveLength(1);
    const unsupported = await q(`appId ne '${API_APP_ID}'`);
    expect(unsupported.statusCode).toBe(400);
    expect(json(unsupported).error.code).toBe('Request_UnsupportedQuery');
    const bad = await q('appId eq');
    expect(bad.statusCode).toBe(400);
    expect(json(bad).error.code).toBe('BadRequest');
  });

  it('applies $select (id always kept) and $top paging', async () => {
    const res = await get('/applications?$select=displayName,appId&$top=1');
    const body = json(res);
    expect(body.value).toHaveLength(1);
    expect(Object.keys(body.value[0]).sort()).toEqual(['appId', 'displayName', 'id']);
    expect(body['@odata.nextLink']).toContain('$top=1');
  });

  it('gets by object id, 404 otherwise (the appId is not an object id)', async () => {
    const id = applicationObjectId(ctx.config, API_APP_ID);
    const ok = await get(`/applications/${id}?$select=displayName`);
    expect(ok.statusCode).toBe(200);
    expect(json(ok)).toMatchObject({ id, displayName: 'Contoso API' });
    expect(json(ok).appId).toBeUndefined();
    expect((await get(`/applications/${API_APP_ID}`)).statusCode).toBe(404);
    const missing = await get(`/applications/${NO_SUCH}`);
    expect(json(missing).error.code).toBe('Request_ResourceNotFound');
  });

  it("gets by alternate key applications(appId='…'), raw or percent-encoded quotes", async () => {
    const raw = await get(`/applications(appId='${API_APP_ID}')`);
    expect(raw.statusCode, raw.body).toBe(200);
    expect(json(raw).appId).toBe(API_APP_ID);
    const enc = await get(`/applications(appId=%27${SPA_APP_ID}%27)`);
    expect(json(enc).appId).toBe(SPA_APP_ID);
    expect((await get("/applications(appId='nope')")).statusCode).toBe(404);
    expect((await get("/applications(foo='x')")).statusCode).toBe(400);
  });
});

describe('servicePrincipals', () => {
  it('lists, gets and gets by appId key', async () => {
    const list = json(await filterQuery('/servicePrincipals', `appId eq '${API_APP_ID}'`));
    expect(list.value).toHaveLength(1);
    expect(list.value[0]).toMatchObject({
      id: servicePrincipalObjectId(ctx.config, API_APP_ID),
      appId: API_APP_ID,
      servicePrincipalType: 'Application',
      servicePrincipalNames: [API_APP_ID, 'api://contoso-api'],
      appOwnerOrganizationId: T,
    });
    const byKey = await get(`/servicePrincipals(appId='${API_APP_ID}')`);
    expect(byKey.statusCode).toBe(200);
    expect(json(byKey).id).toBe(list.value[0].id);
    expect((await get(`/servicePrincipals/${list.value[0].id}`)).statusCode).toBe(200);
    expect((await get(`/servicePrincipals/${API_APP_ID}`)).statusCode).toBe(404);
  });
});

describe('extension properties', () => {
  it('lists the custom attributes on the extensions app only', async () => {
    const id = applicationObjectId(ctx.config, EXTENSION_APP_ID);
    const res = await get(`/applications/${id}/extensionProperties`);
    expect(res.statusCode).toBe(200);
    const value = json(res).value;
    expect(value.map((p: any) => p.name)).toContain(EXT_LOGIN);
    expect(value.find((p: any) => p.name === EXT_LOGIN)).toMatchObject({
      dataType: 'String',
      targetObjects: ['User'],
      appDisplayName: EXTENSIONS_APP_DISPLAY_NAME,
    });
    const types = Object.fromEntries(value.map((p: any) => [p.name.split('_').pop(), p.dataType]));
    expect(types).toMatchObject({ AgeConfirmation15: 'Boolean', VisitCount: 'Integer' });

    const apiId = applicationObjectId(ctx.config, API_APP_ID);
    expect(json(await get(`/applications/${apiId}/extensionProperties`)).value).toEqual([]);
    expect((await get(`/applications/${NO_SUCH}/extensionProperties`)).statusCode).toBe(404);
  });

  it('serves getAvailableExtensionProperties', async () => {
    const url = `${V1}/directoryObjects/getAvailableExtensionProperties`;
    const res = await graphCall(ctx.app, 'POST', url, token, {});
    expect(res.statusCode).toBe(200);
    expect(json(res).value).toHaveLength(4);
    const plain = await delegatedToken(ctx, SEED_USER_ID, ['openid']);
    expect((await graphCall(ctx.app, 'POST', url, plain, {})).statusCode).toBe(403);
  });
});

describe('authentication events flows', () => {
  it('lists user flows as externalUsersSelfServiceSignUpEventsFlow', async () => {
    const res = await get('/identity/authenticationEventsFlows');
    expect(res.statusCode).toBe(200);
    const [flow] = json(res).value;
    expect(flow).toMatchObject({
      '@odata.type': '#microsoft.graph.externalUsersSelfServiceSignUpEventsFlow',
      id: FLOW_ID,
      displayName: 'Sign up and sign in',
      conditions: {
        applications: {
          includeAllApplications: false,
          includeApplications: [{ appId: SPA_APP_ID }],
        },
      },
      onAuthenticationMethodLoadStart: {
        identityProviders: [{ id: 'EmailPassword-OAUTH', identityProviderType: 'EmailPassword' }],
      },
    });
    const attrs = flow.onAttributeCollection.attributes;
    expect(attrs.map((a: any) => a.id.replace(/^extension_[0-9a-f]+_/, 'ext:'))).toEqual([
      'email',
      'givenName',
      'ext:Login',
      'ext:TermsAndPrivacyConsent',
    ]);
    expect(attrs[2]).toMatchObject({ userFlowAttributeType: 'custom', dataType: 'string' });
    expect(attrs[1]).toMatchObject({ userFlowAttributeType: 'builtIn' });
    const inputs = flow.onAttributeCollection.attributeCollectionPage.views[0].inputs;
    expect(inputs).toHaveLength(4);
    expect(inputs[3].inputType).toBe('checkboxSingleSelect');
  });

  it('gets one flow, its includeApplications, and 404s', async () => {
    const one = await get(`/identity/authenticationEventsFlows/${FLOW_ID}`);
    expect(one.statusCode).toBe(200);
    expect(json(one).id).toBe(FLOW_ID);
    const base = `/identity/authenticationEventsFlows/${FLOW_ID}`;
    const tail = 'conditions/applications/includeApplications';
    expect(json(await get(`${base}/${tail}`)).value).toEqual([{ appId: SPA_APP_ID }]);
    const cast = `${base}/microsoft.graph.externalUsersSelfServiceSignUpEventsFlow/${tail}`;
    expect(json(await get(cast)).value).toEqual([{ appId: SPA_APP_ID }]);
    expect((await get('/identity/authenticationEventsFlows/nope')).statusCode).toBe(404);
    expect((await get(`/identity/authenticationEventsFlows/nope/${tail}`)).statusCode).toBe(404);
  });

  it('lists nothing without user flows', async () => {
    const d = doc();
    d.userFlows = [];
    await boot({}, d);
    expect(json(await get('/identity/authenticationEventsFlows')).value).toEqual([]);
  });
});

describe('identity providers', () => {
  it('lists the built-in provider, e-mail one-time passcode without passwords', async () => {
    const pw = json(await get('/identity/identityProviders')).value;
    expect(pw).toEqual([expect.objectContaining({ id: 'EmailPassword-OAUTH' })]);
    await boot({ requirePassword: false });
    const otp = json(await get('/identity/identityProviders')).value;
    expect(otp).toEqual([
      expect.objectContaining({ id: 'EmailOtpSignup-OAUTH', identityProviderType: 'EmailOTP' }),
    ]);
  });

  it('adds federated providers when the directory declares them', async () => {
    const d = doc();
    d.identityProviders = [
      { id: 'Google-OAUTH', type: 'google', displayName: 'Google' },
      { id: 'Apple-OAUTH', type: 'apple', displayName: 'Apple' },
      { id: 'Corp-OIDC', type: 'oidc', displayName: 'Corp', issuer: 'https://idp.example.test' },
    ];
    await boot({}, d);
    const value = json(await get('/identity/identityProviders')).value;
    expect(value.map((p: any) => p.id)).toEqual([
      'EmailPassword-OAUTH',
      'Google-OAUTH',
      'Apple-OAUTH',
      'Corp-OIDC',
    ]);
    expect(value[1]).toMatchObject({
      '@odata.type': '#microsoft.graph.socialIdentityProvider',
      identityProviderType: 'Google',
      clientSecret: '******',
    });
    expect(value[2]['@odata.type']).toBe('#microsoft.graph.appleManagedIdentityProvider');
    expect(value[3]).toMatchObject({
      '@odata.type': '#microsoft.graph.oidcIdentityProvider',
      issuer: 'https://idp.example.test',
      wellKnownEndpoint: 'https://idp.example.test/.well-known/openid-configuration',
    });
  });
});

describe('custom authentication extensions', () => {
  it('lists the configured callouts', async () => {
    const res = await get('/identity/customAuthenticationExtensions');
    expect(res.statusCode).toBe(200);
    const [otp, issuance] = json(res).value;
    expect(otp).toMatchObject({
      '@odata.type': '#microsoft.graph.onOtpSendCustomExtension',
      authenticationConfiguration: { resourceId: API_APP_ID },
      endpointConfiguration: { targetUrl: OTP_URL },
      clientConfiguration: { timeoutInMilliseconds: 1000, maximumRetries: 1 },
    });
    expect(issuance).toMatchObject({
      '@odata.type': '#microsoft.graph.onTokenIssuanceStartCustomExtension',
      authenticationConfiguration: { resourceId: 'api://contoso-api' },
      endpointConfiguration: { targetUrl: TOKEN_URL },
    });
    expect(otp.id).not.toBe(issuance.id);
  });

  it('is empty without callouts', async () => {
    await boot({ otpSendCallout: undefined, tokenIssuanceCallout: undefined });
    expect(json(await get('/identity/customAuthenticationExtensions')).value).toEqual([]);
  });
});

describe('organization', () => {
  it('returns the CIAM tenant with its verified domains', async () => {
    const res = await get('/organization');
    expect(res.statusCode).toBe(200);
    const [org] = json(res).value;
    expect(org).toMatchObject({ id: T, displayName: 'Contoso Example', tenantType: 'CIAM' });
    expect(org.verifiedDomains).toEqual([
      expect.objectContaining({
        name: 'contoso.onmicrosoft.com',
        isInitial: true,
        isDefault: false,
      }),
      expect.objectContaining({ name: DOMAIN, isDefault: true, isInitial: false }),
    ]);
    expect(json(await get(`/organization/${T}`)).id).toBe(T);
    expect((await get(`/organization/${NO_SUCH}`)).statusCode).toBe(404);
  });

  it('uses <tenantId>.onmicrosoft.com as the only domain without a tenant domain', async () => {
    const d = doc();
    (d.tenant as Record<string, unknown>).domain = undefined;
    await boot({}, d);
    const [org] = json(await get('/organization')).value;
    expect(org.verifiedDomains).toEqual([
      expect.objectContaining({ name: `${T}.onmicrosoft.com`, isInitial: true, isDefault: true }),
    ]);
  });

  it('reports the onmicrosoft.com tenant domain once, as initial and default', async () => {
    const d = doc();
    (d.tenant as Record<string, unknown>).domain = 'contoso.onmicrosoft.com';
    await boot({}, d);
    const [org] = json(await get('/organization')).value;
    expect(org.verifiedDomains).toEqual([
      expect.objectContaining({
        name: 'contoso.onmicrosoft.com',
        isInitial: true,
        isDefault: true,
      }),
    ]);
  });

  it('is AAD without user flows and an External ID issuer', async () => {
    const d = doc();
    d.userFlows = [];
    await boot({}, d);
    expect(json(await get('/organization')).value[0].tenantType).toBe('AAD');
  });

  it('limits a User.Read token to id, displayName and verifiedDomains', async () => {
    const t = await delegatedToken(ctx, SEED_USER_ID, ['User.Read']);
    const [org] = json(await get('/organization', t)).value;
    expect(org.tenantType).toBeNull();
    expect(org.displayName).toBe('Contoso Example');
    expect(org.verifiedDomains).toHaveLength(2);
  });
});
