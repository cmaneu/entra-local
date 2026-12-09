import { randomUUID } from 'node:crypto';
import type { Config } from '../config/schema.js';
import { deterministicGuid } from '../config/directoryFile.js';
import type { Store } from '../store/store.js';
import type { AppRegistration, User } from '../store/types.js';
import {
  announceCallout,
  calloutClient,
  createCustomExtensionCaller,
  customExtensionErrorDescription,
  failure,
  parseJsonAnswer,
  servicePrincipalRef,
  singleAction,
  type CalloutLog,
  type CalloutServices,
  type Failed,
  type ServicePrincipalRef,
} from './customExtension.js';

/**
 * The OnTokenIssuanceStart custom authentication extension callout (Entra "custom claims
 * provider"): while a delegated token is issued, the emulator posts the sign-in context to a REST
 * endpoint and adds the claims the endpoint returns to the ID token and the access token. A failed
 * call fails the token request. See `docs/token-issuance-callout.md`.
 *
 * Contract: https://learn.microsoft.com/en-us/entra/identity-platform/custom-claims-provider-reference
 * The generic caller (token, POST, timeout, retries, error codes, logging) is `customExtension.ts`.
 */

export const TOKEN_ISSUANCE_EVENT_TYPE = 'microsoft.graph.authenticationEvent.tokenIssuanceStart';
export const TOKEN_ISSUANCE_DATA_TYPE = 'microsoft.graph.onTokenIssuanceStartCalloutData';
export const PROVIDE_CLAIMS_ACTION = 'microsoft.graph.tokenIssuanceStart.provideClaimsForToken';

/** Maximum size of all claim keys and values together (Microsoft: 3 KB). */
export const MAX_CLAIMS_BYTES = 3 * 1024;

/**
 * Claims a claims provider can never set (they would break the token's identity or validation):
 * they are dropped, with a warning. This is Entra's JWT restricted claim set, from Microsoft Learn,
 * "Claims customization" (https://learn.microsoft.com/en-us/entra/identity-platform/reference-claims-customization),
 * lower-cased; the names are compared case-insensitively. Any name starting with `xms_` or `extn.`
 * is restricted too ({@link RESTRICTED_PREFIXES}).
 */
export const PROTECTED_CLAIMS: readonly string[] = [
  '_claim_names',
  '_claim_sources',
  'aai',
  'access_token',
  'account_type',
  'acct',
  'acr',
  'acrs',
  'actor',
  'actortoken',
  'agegroup',
  'aio',
  'altsecid',
  'amr',
  'app_chain',
  'app_displayname',
  'app_res',
  'appctx',
  'appctxsender',
  'appid',
  'appidacr',
  'assertion',
  'at_hash',
  'aud',
  'auth_data',
  'auth_time',
  'authorization_code',
  'azp',
  'azpacr',
  'bk_claim',
  'bk_enclave',
  'bk_pub',
  'brk_client_id',
  'brk_redirect_uri',
  'c_hash',
  'ca_enf',
  'ca_policy_result',
  'capolids',
  'capolids_latebind',
  'cc',
  'cert_token_use',
  'child_client_id',
  'child_redirect_uri',
  'client_id',
  'client_ip',
  'cloud_graph_host_name',
  'cloud_instance_host_name',
  'cloud_instance_name',
  'cloudassignedmdmid',
  'cnf',
  'code',
  'controls',
  'controls_auds',
  'credential_keys',
  'csr',
  'csr_type',
  'ctry',
  'deviceid',
  'dns_names',
  'domain_dns_name',
  'domain_netbios_name',
  'e_exp',
  'email',
  'endpoint',
  'enfpolids',
  'exp',
  'expires_on',
  'fido_auth_data',
  'fido_ver',
  'fwd',
  'fwd_appidacr',
  'grant_type',
  'graph',
  'group_sids',
  'groups',
  'hasgroups',
  'hash_alg',
  'haswids',
  'home_oid',
  'home_puid',
  'home_tid',
  'iat',
  'identityprovider',
  'idp',
  'idtyp',
  'in_corp',
  'instance',
  'inviteticket',
  'ipaddr',
  'isbrowserhostedapp',
  'iss',
  'isviral',
  'jwk',
  'key_id',
  'key_type',
  'login_hint',
  'mam_compliance_url',
  'mam_enrollment_url',
  'mam_terms_of_use_url',
  'mdm_compliance_url',
  'mdm_enrollment_url',
  'mdm_terms_of_use_url',
  'msgraph_host',
  'msproxy',
  'nameid',
  'nbf',
  'netbios_name',
  'nickname',
  'nonce',
  'oid',
  'on_prem_id',
  'onprem_sam_account_name',
  'onprem_sid',
  'openid2_id',
  'origin_header',
  'password',
  'platf',
  'polids',
  'pop_jwk',
  'preferred_username',
  'previous_refresh_token',
  'primary_sid',
  'prov_data',
  'puid',
  'pwd_exp',
  'pwd_url',
  'rdp_bt',
  'redirect_uri',
  'refresh_token',
  'refresh_token_issued_on',
  'refreshtoken',
  'request_nonce',
  'resource',
  'rh',
  'role',
  'roles',
  'rp_id',
  'rt_type',
  'scope',
  'scp',
  'secaud',
  'sid',
  'signature',
  'signin_state',
  'source_anchor',
  'src1',
  'src2',
  'sub',
  'target_deviceid',
  'tbid',
  'tbidv2',
  'tenant_ctry',
  'tenant_display_name',
  'tenant_id',
  'tenant_region_scope',
  'tenant_region_sub_scope',
  'thumbnail_photo',
  'tid',
  'tokenautologonenabled',
  'trustedfordelegation',
  'ttr',
  'unique_name',
  'upn',
  'user_agent',
  'user_setting_sync_url',
  'username',
  'uti',
  'ver',
  'verified_primary_email',
  'verified_secondary_email',
  'vnet',
  'vsm_binding_key',
  'wamcompat_client_info',
  'wamcompat_id_token',
  'wamcompat_scopes',
  'wids',
  'win_ver',
  'x5c_ca',
  'xcb2b_rclient',
  'xcb2b_rcloud',
  'xcb2b_rtenant',
  'ztdid',
];
/** Restricted claim-name prefixes (lower-case). */
export const RESTRICTED_PREFIXES: readonly string[] = ['xms_', 'extn.'];
const PROTECTED = new Set(PROTECTED_CLAIMS);

/** Whether a claims provider may not set `name` (restricted claim set, case-insensitive). */
export function isProtectedClaim(name: string): boolean {
  const lower = name.toLowerCase();
  return PROTECTED.has(lower) || RESTRICTED_PREFIXES.some((p) => lower.startsWith(p));
}

/** A claim value Entra accepts from a claims provider: a string or an array of strings. */
export type ProvidedClaimValue = string | string[];
export type ProvidedClaims = Record<string, ProvidedClaimValue>;

export interface TokenIssuanceCalloutRequest {
  type: typeof TOKEN_ISSUANCE_EVENT_TYPE;
  source: string;
  data: {
    '@odata.type': typeof TOKEN_ISSUANCE_DATA_TYPE;
    tenantId: string;
    authenticationEventListenerId: string;
    customAuthenticationExtensionId: string;
    authenticationContext: {
      correlationId: string;
      client: { ip: string; locale: string; market: string };
      protocol: 'OAUTH2.0';
      clientServicePrincipal: ServicePrincipalRef;
      resourceServicePrincipal: ServicePrincipalRef;
      user: Record<string, string>;
    };
  };
}

export interface TokenIssuanceContext {
  tenantId: string;
  /** The client application (the `client_id`). */
  client: AppRegistration;
  /** The resource app (the access token audience): its registration, or only its identifier. */
  resource: { appId: string; registration?: AppRegistration | undefined };
  /** The configured Graph resource id: a resource equal to it is described as Microsoft Graph. */
  graphResourceId?: string | undefined;
  user: User;
  clientIp?: string | undefined;
  locale?: string | undefined;
  correlationId?: string | undefined;
}

/** `2016-03-01T15:23:40Z`: the format of the reference's `createdDateTime`. */
function isoSeconds(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The reference's `user` object, with the fields the emulator knows (null fields are omitted). */
function userObject(user: User): Record<string, string> {
  const fields: Record<string, string | null> = {
    createdDateTime: isoSeconds(user.createdAt),
    displayName: user.displayName,
    givenName: user.givenName,
    id: user.id,
    mail: user.mail,
    surname: user.surname,
    userPrincipalName: user.userPrincipalName,
    userType: 'Member',
  };
  return Object.fromEntries(
    Object.entries(fields).filter((e): e is [string, string] => e[1] !== null),
  );
}

/** Microsoft Graph's application id, which Entra sends for a Graph audience. */
export const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';

export function buildTokenIssuancePayload(ctx: TokenIssuanceContext): TokenIssuanceCalloutRequest {
  const { tenantId } = ctx;
  const isGraph =
    ctx.graphResourceId !== undefined &&
    ctx.resource.appId.toLowerCase() === ctx.graphResourceId.toLowerCase();
  const resourceAppId = isGraph ? GRAPH_APP_ID : ctx.resource.appId;
  const resourceName = isGraph ? 'Microsoft Graph' : ctx.resource.registration?.displayName;
  return {
    type: TOKEN_ISSUANCE_EVENT_TYPE,
    source: `/tenants/${tenantId}/applications/${resourceAppId}`,
    data: {
      '@odata.type': TOKEN_ISSUANCE_DATA_TYPE,
      tenantId,
      authenticationEventListenerId: deterministicGuid(`${tenantId}:onTokenIssuanceStart:listener`),
      customAuthenticationExtensionId: deterministicGuid(
        `${tenantId}:onTokenIssuanceStart:extension`,
      ),
      authenticationContext: {
        correlationId: ctx.correlationId ?? randomUUID(),
        client: calloutClient(ctx.clientIp, ctx.locale),
        protocol: 'OAUTH2.0',
        clientServicePrincipal: servicePrincipalRef(
          tenantId,
          ctx.client.appId,
          ctx.client.displayName,
        ),
        resourceServicePrincipal: servicePrincipalRef(tenantId, resourceAppId, resourceName),
        user: userObject(ctx.user),
      },
    },
  };
}

/**
 * Judge the receiver's answer: success is exactly `200`, JSON, one `provideClaimsForToken` action
 * with a `claims` object whose values are strings or arrays of strings (the data types Microsoft
 * supports), keys not empty, together at most 3 KB. Retryable: 5xx only.
 */
export function interpretTokenIssuanceResponse(
  status: number,
  contentType: string | null,
  body: string,
): { ok: true; claims: ProvidedClaims } | Failed {
  const answer = parseJsonAnswer(status, contentType, body);
  if (!answer.ok) return answer;
  const action = singleAction(answer.json, PROVIDE_CLAIMS_ACTION, body);
  if (!action.ok) return action;
  const { claims } = action.action;
  if (claims === undefined || claims === null) return failure('nullClaims', false, '', body);
  if (typeof claims !== 'object' || Array.isArray(claims)) {
    return failure('invalidBody', false, 'claims is not an object', body);
  }
  let size = 0;
  for (const [key, value] of Object.entries(claims)) {
    if (key.trim() === '') return failure('emptyClaimKey', false, '', body);
    const values = Array.isArray(value) ? value : [value];
    if (!values.every((v) => typeof v === 'string')) {
      return failure(
        'invalidBody',
        false,
        `claim '${key}' is not a string or a string array`,
        body,
      );
    }
    size +=
      Buffer.byteLength(key) +
      values.reduce((n: number, v) => n + Buffer.byteLength(v as string), 0);
  }
  if (size > MAX_CLAIMS_BYTES) {
    return failure('claimsSizeExceeded', false, `${size} bytes`, body);
  }
  return { ok: true, claims: claims as ProvidedClaims };
}

/**
 * Copy `provided` into a token's claim set, never overwriting a protected claim. Returns the names
 * that were dropped for being protected.
 */
export function applyProvidedClaims(
  target: Record<string, unknown>,
  provided: ProvidedClaims,
): string[] {
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(provided)) {
    if (isProtectedClaim(name)) {
      dropped.push(name);
      continue;
    }
    target[name] = value;
  }
  return dropped;
}

/** The token request failed because the callout did; the token endpoint answers with this. */
export class TokenIssuanceCalloutError extends Error {
  constructor(
    readonly errorCode: number,
    readonly extensionName: string,
  ) {
    super(`Token issuance callout failed: ${extensionName} (${errorCode})`);
    this.name = 'TokenIssuanceCalloutError';
  }

  /** The OAuth error text, shaped like the OTP callout's (`AADSTS1100001` with the inner code). */
  // provisional: replace from golden fixtures (error code, HTTP status and text)
  get description(): string {
    return customExtensionErrorDescription(this.errorCode);
  }
}

/** The one start-up line (and the warning for a resource that is not registered). */
export function announceTokenIssuanceCallout(
  callout: NonNullable<Config['tokenIssuanceCallout']>,
  store: Store,
  log: CalloutLog,
): void {
  const apps = callout.appIds.length > 0 ? callout.appIds.join(',') : 'all';
  announceCallout('Token issuance callout', callout, { store, log }, 'no token can be issued', [
    `apps ${apps}`,
  ]);
}

export interface TokenIssuanceCalloutDeps extends CalloutServices {
  config: Config;
}

export interface TokenIssuanceCallout {
  /** Whether tokens issued to this client app go through the callout. */
  appliesTo(clientAppId: string): boolean;
  /** The claims the receiver provides; throws {@link TokenIssuanceCalloutError} on any failure. */
  provideClaims(ctx: TokenIssuanceContext): Promise<ProvidedClaims>;
}

export function createTokenIssuanceCallout(deps: TokenIssuanceCalloutDeps): TokenIssuanceCallout {
  const callout = deps.config.tokenIssuanceCallout;
  if (!callout) throw new Error('createTokenIssuanceCallout needs config.tokenIssuanceCallout');
  const apps = new Set(callout.appIds.map((id) => id.toLowerCase()));
  const caller = createCustomExtensionCaller({
    ...deps,
    endpoint: callout,
    label: 'Token issuance callout',
  });

  return {
    appliesTo: (clientAppId) => apps.size === 0 || apps.has(clientAppId.toLowerCase()),

    async provideClaims(ctx) {
      const result = await caller.call({
        buildPayload: () => buildTokenIssuancePayload(ctx),
        interpret: (status, contentType, body) => {
          const verdict = interpretTokenIssuanceResponse(status, contentType, body);
          return verdict.ok ? { ok: true, value: verdict.claims } : verdict;
        },
        describeSuccess: (ms) =>
          `Token issuance callout accepted the request for ${ctx.user.userPrincipalName} ` +
          `(client ${ctx.client.appId}, HTTP 200, ${ms} ms)`,
        describeOutcome: `no token was issued to ${ctx.user.userPrincipalName} (client ${ctx.client.appId})`,
      });
      if (!result.ok) throw new TokenIssuanceCalloutError(result.errorCode, result.name);
      return result.value;
    },
  };
}
