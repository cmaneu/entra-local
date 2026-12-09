import {
  deterministicGuid,
  initialTenantDomain,
  resolveTenantDomain,
} from '../../config/directoryFile.js';
import type { ResolvedIdentityProvider, ResolvedUserFlow } from '../../config/directoryFile.js';
import type { Config } from '../../config/schema.js';
import { graphMetadataContextUrl } from '../../http/pathmap.js';
import { attributeWireName, extensionName } from '../../identity/userFlows.js';
import type { Store } from '../../store/store.js';
import type { AppRegistration } from '../../store/types.js';
import {
  effectiveAccessTokenVersion,
  isExternalIdDirectory,
} from '../../tokens/accessTokenVersion.js';

/**
 * Microsoft Graph v1.0 shapes of the directory objects the emulator exposes read-only: applications,
 * service principals, extension properties, authentication events flows, identity providers, custom
 * authentication extensions and the organization. Shapes follow the Graph v1.0 reference; a
 * property the emulator cannot know is `null` (or an empty collection) rather than absent.
 */

type Json = Record<string, unknown>;

/** `appDisplayName` of the extensions app (Microsoft Learn, "define custom attributes"). */
export const EXTENSIONS_APP_DISPLAY_NAME =
  'b2c-extensions-app. Do not modify. Used by AADB2C for storing user data.';

const iso = (epochSeconds: number): string => new Date(epochSeconds * 1000).toISOString();

// --- applications and service principals ---------------------------------------------------------

/** Object id of the application registered as `appId` (the emulator keys apps by `appId` only). */
export function applicationObjectId(config: Pick<Config, 'tenantId'>, appId: string): string {
  return deterministicGuid(`${config.tenantId}:application:${appId.toLowerCase()}`);
}

/** Object id of the service principal of `appId`. */
export function servicePrincipalObjectId(config: Pick<Config, 'tenantId'>, appId: string): string {
  return deterministicGuid(`${config.tenantId}:servicePrincipal:${appId.toLowerCase()}`);
}

/**
 * The registered apps plus, when the directory declares an `extensionAppId` that no app uses, a
 * synthetic `b2c-extensions-app` (every B2C / External ID tenant has one; scripts look it up by
 * display name to learn the extension app id).
 */
export function listAppRegistrations(
  store: Store,
  config: Pick<Config, 'directory' | 'tenantId'>,
): AppRegistration[] {
  const apps = store.apps.list({ skip: 0, top: Math.max(store.apps.count(), 1) });
  const extensionAppId = config.directory?.extensionAppId;
  if (extensionAppId && !apps.some((a) => a.appId.toLowerCase() === extensionAppId)) {
    apps.push({
      appId: extensionAppId,
      tenantId: config.tenantId,
      displayName: EXTENSIONS_APP_DISPLAY_NAME,
      isConfidential: false,
      appIdUri: null,
      optionalClaims: { idToken: [], accessToken: [] },
      groupMembershipClaims: 'None',
      groupOverageLimit: null,
      requestedAccessTokenVersion: null,
      createdAt: store.tenants.get(config.tenantId)?.createdAt ?? 0,
    });
  }
  return apps;
}

function scopesOf(store: Store, appId: string): Json[] {
  return store.apps.listScopes(appId).map((s) => ({
    id: s.id,
    value: s.value,
    type: 'User',
    isEnabled: s.isEnabled,
    adminConsentDisplayName: s.adminConsentDisplayName,
    adminConsentDescription: s.adminConsentDisplayName,
    userConsentDisplayName: null,
    userConsentDescription: null,
  }));
}

function rolesOf(store: Store, appId: string): Json[] {
  return store.apps.listRoles(appId).map((r) => ({
    id: r.id,
    value: r.value,
    displayName: r.displayName ?? r.value,
    description: r.displayName ?? r.value,
    allowedMemberTypes: r.allowedMemberTypes.split(',').filter((t) => t !== ''),
    isEnabled: r.isEnabled,
    origin: 'Application',
  }));
}

/** `microsoft.graph.application`. */
export function toGraphApplication(
  store: Store,
  config: Pick<Config, 'tenantId' | 'issuer' | 'directory'>,
  app: AppRegistration,
): Json {
  const uris = store.apps.listRedirectUris(app.appId);
  const byType = (type: string): string[] => uris.filter((u) => u.type === type).map((u) => u.uri);
  return {
    id: applicationObjectId(config, app.appId),
    deletedDateTime: null,
    appId: app.appId,
    displayName: app.displayName,
    description: null,
    createdDateTime: iso(app.createdAt),
    identifierUris: app.appIdUri ? [app.appIdUri] : [],
    signInAudience: 'AzureADMyOrg',
    publisherDomain: resolveTenantDomain(config.directory, config.tenantId),
    isFallbackPublicClient: !app.isConfidential,
    groupMembershipClaims: app.groupMembershipClaims === 'None' ? null : app.groupMembershipClaims,
    api: {
      requestedAccessTokenVersion: effectiveAccessTokenVersion(app, config),
      acceptMappedClaims: null,
      knownClientApplications: [],
      preAuthorizedApplications: [],
      oauth2PermissionScopes: scopesOf(store, app.appId),
    },
    appRoles: rolesOf(store, app.appId),
    optionalClaims: {
      idToken: app.optionalClaims.idToken,
      accessToken: app.optionalClaims.accessToken,
      saml2Token: [],
    },
    web: {
      homePageUrl: null,
      logoutUrl: null,
      redirectUris: byType('web'),
      implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false },
    },
    spa: { redirectUris: byType('spa') },
    publicClient: { redirectUris: byType('native') },
    keyCredentials: [],
    passwordCredentials: store.apps.listSecrets(app.appId).map((s) => ({
      keyId: s.id,
      displayName: s.displayName,
      hint: s.hint,
      secretText: null,
      startDateTime: iso(s.createdAt),
      endDateTime: s.expiresAt === null ? null : iso(s.expiresAt),
    })),
  };
}

/** `microsoft.graph.servicePrincipal`. */
export function toGraphServicePrincipal(
  store: Store,
  config: Pick<Config, 'tenantId' | 'directory'>,
  app: AppRegistration,
): Json {
  const uris = store.apps.listRedirectUris(app.appId);
  return {
    id: servicePrincipalObjectId(config, app.appId),
    deletedDateTime: null,
    accountEnabled: true,
    appId: app.appId,
    appOwnerOrganizationId: config.tenantId,
    appRoleAssignmentRequired: false,
    displayName: app.displayName,
    servicePrincipalType: 'Application',
    signInAudience: 'AzureADMyOrg',
    servicePrincipalNames: app.appIdUri ? [app.appId, app.appIdUri] : [app.appId],
    replyUrls: uris.filter((u) => u.type !== 'spa').map((u) => u.uri),
    tags: [],
    appRoles: rolesOf(store, app.appId),
    oauth2PermissionScopes: scopesOf(store, app.appId),
    keyCredentials: [],
    passwordCredentials: [],
  };
}

// --- extension properties ------------------------------------------------------------------------

const EXTENSION_DATA_TYPES = { string: 'String', boolean: 'Boolean', int64: 'Integer' } as const;

/** `microsoft.graph.extensionProperty` objects: the directory's custom attributes. */
export function toExtensionProperties(config: Pick<Config, 'tenantId' | 'directory'>): Json[] {
  const directory = config.directory;
  if (!directory?.extensionAppId) return [];
  return directory.customAttributes.map((attr) => {
    const name = extensionName(config, attr.name) as string;
    return {
      id: deterministicGuid(`${config.tenantId}:extensionProperty:${name.toLowerCase()}`),
      deletedDateTime: null,
      appDisplayName: EXTENSIONS_APP_DISPLAY_NAME,
      dataType: EXTENSION_DATA_TYPES[attr.dataType],
      isMultiValued: false,
      isSyncedFromOnPremises: false,
      name,
      targetObjects: ['User'],
    };
  });
}

// --- identity providers --------------------------------------------------------------------------

/**
 * The federated providers of the directory file (`identityProviders[]`; simulated, see
 * docs/federation.md).
 */
export function federatedProviders(
  config: Pick<Config, 'directory'>,
): readonly ResolvedIdentityProvider[] {
  return config.directory?.identityProviders ?? [];
}

const SOCIAL = { google: 'Google', facebook: 'Facebook' } as const;

/** The built-in local account provider: e-mail with password, else e-mail one-time passcode. */
export function builtInProvider(config: Pick<Config, 'requirePassword'>): Json {
  return config.requirePassword
    ? {
        '@odata.type': '#microsoft.graph.builtInIdentityProvider',
        id: 'EmailPassword-OAUTH',
        displayName: 'Email with password',
        identityProviderType: 'EmailPassword',
        state: null,
      }
    : {
        '@odata.type': '#microsoft.graph.builtInIdentityProvider',
        id: 'EmailOtpSignup-OAUTH',
        displayName: 'Email One Time Passcode',
        identityProviderType: 'EmailOTP',
        state: null,
      };
}

/**
 * One federated provider as Graph lists it; secrets are masked. Types per Learn:
 * `socialIdentityProvider` (Google, Facebook), `appleManagedIdentityProvider` and the external
 * tenant `oidcIdentityProvider`.
 */
function federatedProvider(p: ResolvedIdentityProvider): Json {
  switch (p.type) {
    case 'oidc':
      return {
        '@odata.type': '#microsoft.graph.oidcIdentityProvider',
        id: p.id,
        displayName: p.displayName,
        clientId: 'entra-local',
        issuer: p.issuer,
        wellKnownEndpoint: `${p.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`,
        responseType: 'code',
        scope: 'openid profile email',
        clientAuthentication: {
          '@odata.type': '#microsoft.graph.oidcClientSecretAuthentication',
          clientSecret: '******',
          method: 'client_secret_post',
        },
      };
    case 'apple':
      return {
        '@odata.type': '#microsoft.graph.appleManagedIdentityProvider',
        id: p.id,
        displayName: p.displayName,
        developerId: 'entra-local',
        serviceId: 'entra-local',
        keyId: 'entra-local',
        certificateData: '******',
      };
    default:
      return {
        '@odata.type': '#microsoft.graph.socialIdentityProvider',
        id: p.id,
        displayName: p.displayName,
        identityProviderType: SOCIAL[p.type],
        clientId: 'entra-local',
        clientSecret: '******',
      };
  }
}

/** Everything `GET /identity/identityProviders` lists. */
export function toIdentityProviders(config: Pick<Config, 'directory' | 'requirePassword'>): Json[] {
  return [builtInProvider(config), ...federatedProviders(config).map(federatedProvider)];
}

// --- authentication events flows -----------------------------------------------------------------

/** Type name of the one flow kind External ID has. */
export const FLOW_TYPE = 'microsoft.graph.externalUsersSelfServiceSignUpEventsFlow';

function flowInput(attribute: string, label: string, inputType: string, extras: Json = {}): Json {
  return {
    attribute,
    label,
    inputType,
    defaultValue: null,
    hidden: false,
    editable: true,
    writeToDirectory: true,
    required: true,
    validationRegEx: '^.*',
    options: [],
    ...extras,
  };
}

const BUILT_IN_LABELS: Record<string, string> = {
  givenName: 'Given Name',
  surname: 'Surname',
  displayName: 'Display Name',
};

/** `@odata.context` of a flow's `conditions/applications/includeApplications` collection. */
export function flowIncludeApplicationsContext(config: Config, flowId: string): string {
  return graphMetadataContextUrl(
    config,
    `identity/authenticationEventsFlows('${flowId}')/${FLOW_TYPE}/conditions/applications/includeApplications`,
  );
}

/** `microsoft.graph.externalUsersSelfServiceSignUpEventsFlow`. */
export function toGraphFlow(config: Config, flow: ResolvedUserFlow): Json {
  const attributes = flow.attributes.map((a) => ({
    id: attributeWireName(config, a),
    label: a.custom ? a.name : (BUILT_IN_LABELS[a.name] ?? a.name),
    custom: a.custom,
    dataType: a.dataType,
  }));
  return {
    '@odata.type': `#${FLOW_TYPE}`,
    id: flow.id,
    displayName: flow.displayName,
    description: null,
    onAttributeCollectionStart: null,
    onAttributeCollectionSubmit: null,
    conditions: {
      applications: {
        includeAllApplications: false,
        'includeApplications@odata.context': flowIncludeApplicationsContext(config, flow.id),
        includeApplications: flow.applications.map((appId) => ({ appId })),
      },
    },
    onInteractiveAuthFlowStart: {
      '@odata.type': '#microsoft.graph.onInteractiveAuthFlowStartExternalUsersSelfServiceSignUp',
      isSignUpAllowed: true,
    },
    onAuthenticationMethodLoadStart: {
      '@odata.type':
        '#microsoft.graph.onAuthenticationMethodLoadStartExternalUsersSelfServiceSignUp',
      identityProviders: toIdentityProviders(config),
    },
    onAttributeCollection: {
      '@odata.type': '#microsoft.graph.onAttributeCollectionExternalUsersSelfServiceSignUp',
      attributeCollectionPage: {
        views: [
          {
            title: null,
            description: null,
            inputs: [
              flowInput('email', 'Email Address', 'text', { hidden: true, editable: false }),
              ...attributes.map((a) =>
                flowInput(
                  a.id,
                  a.label,
                  a.dataType === 'boolean' ? 'checkboxSingleSelect' : 'text',
                ),
              ),
            ],
          },
        ],
      },
      attributes: [
        {
          id: 'email',
          displayName: 'Email Address',
          description: 'Email address of the user',
          userFlowAttributeType: 'builtIn',
          dataType: 'string',
        },
        ...attributes.map((a) => ({
          id: a.id,
          displayName: a.label,
          description: a.label,
          userFlowAttributeType: a.custom ? 'custom' : 'builtIn',
          dataType: a.dataType,
        })),
      ],
    },
    onUserCreateStart: {
      '@odata.type': '#microsoft.graph.onUserCreateStartExternalUsersSelfServiceSignUp',
      userTypeToCreate: 'member',
    },
  };
}

// --- custom authentication extensions ------------------------------------------------------------

/** `onOtpSendCustomExtension` / `onTokenIssuanceStartCustomExtension` for the configured callouts. */
export function toCustomAuthenticationExtensions(
  config: Pick<Config, 'tenantId' | 'otpSendCallout' | 'tokenIssuanceCallout'>,
): Json[] {
  const base = (
    kind: 'onOtpSend' | 'onTokenIssuanceStart',
    endpoint: NonNullable<Config['otpSendCallout']>,
  ): Json => ({
    '@odata.type': `#microsoft.graph.${kind}CustomExtension`,
    id: deterministicGuid(`${config.tenantId}:${kind}:extension`),
    displayName: `${kind}CustomExtension`,
    description: null,
    clientConfiguration: {
      timeoutInMilliseconds: endpoint.timeoutMs,
      maximumRetries: endpoint.maxRetries,
    },
    behaviorOnError: null,
    authenticationConfiguration: {
      '@odata.type': '#microsoft.graph.azureAdTokenAuthentication',
      resourceId: endpoint.resource,
    },
    endpointConfiguration: {
      '@odata.type': '#microsoft.graph.httpRequestEndpoint',
      targetUrl: endpoint.url,
    },
  });
  const out: Json[] = [];
  if (config.otpSendCallout) out.push(base('onOtpSend', config.otpSendCallout));
  if (config.tokenIssuanceCallout) {
    out.push({
      ...base('onTokenIssuanceStart', config.tokenIssuanceCallout),
      claimsForTokenConfiguration: [],
    });
  }
  return out;
}

// --- organization --------------------------------------------------------------------------------

/** `microsoft.graph.organization`; `limited` keeps only `id`, `displayName`, `verifiedDomains`. */
export function toGraphOrganization(
  store: Store,
  config: Pick<Config, 'tenantId' | 'issuer' | 'directory'>,
  limited: boolean,
): Json {
  const tenant = store.tenants.get(config.tenantId);
  const domain = resolveTenantDomain(config.directory, config.tenantId);
  const initial = initialTenantDomain(config.directory, config.tenantId);
  const domainEntry = (name: string, isDefault: boolean, isInitial: boolean): Json => ({
    capabilities: 'Email, OfficeCommunicationsOnline',
    isDefault,
    isInitial,
    name,
    type: 'Managed',
  });
  const verifiedDomains =
    domain === initial
      ? [domainEntry(initial, true, true)]
      : [domainEntry(initial, false, true), domainEntry(domain, true, false)];
  const displayName = config.directory?.tenant.displayName ?? tenant?.displayName ?? domain;
  const core = {
    id: config.tenantId,
    deletedDateTime: null,
    displayName,
    verifiedDomains,
    businessPhones: [],
    city: null,
    country: null,
    countryLetterCode: null,
    preferredLanguage: null,
  };
  if (limited) return { ...core, createdDateTime: null, tenantType: null };
  return {
    ...core,
    createdDateTime: tenant ? iso(tenant.createdAt) : null,
    marketingNotificationEmails: [],
    onPremisesSyncEnabled: null,
    preferredLanguage: 'en',
    securityComplianceNotificationMails: [],
    securityComplianceNotificationPhones: [],
    technicalNotificationMails: [],
    tenantType: isExternalIdDirectory(config) ? 'CIAM' : 'AAD',
    assignedPlans: [],
    provisionedPlans: [],
  };
}
