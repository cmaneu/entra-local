import { z } from 'zod';
import type { ResolvedDirectory } from './directoryFile.js';

/** RFC 4122 GUID (any version), case-insensitive. */
export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const NODE_ENVS = ['development', 'test', 'production'] as const;

/**
 * How the advertised per-surface origins are derived by default (when no explicit origin override
 * is set): `subdomains` advertises `login.`/`portal.`/`graph.<baseDomain>`; `compat` collapses them
 * onto the loopback `localhost` host. `npm start` / the SEA binary default to `subdomains`; the
 * Docker image sets `compat` (a container cannot make `*.entra.localhost` resolve on the host).
 */
const ORIGIN_MODES = ['subdomains', 'compat'] as const;

/** Coerce an env-string / value into a boolean, leaving invalid input to fail validation. */
function coerceBool(v: unknown): unknown {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  return v;
}

/** Coerce an env-string into a number, leaving invalid input to fail validation. */
function coerceNum(v: unknown): unknown {
  if (typeof v === 'string') {
    if (v.trim() === '') return NaN;
    return Number(v);
  }
  return v;
}

/**
 * Normalize a comma-separated string (env) or array (config file) into a trimmed string[].
 * Missing/empty input becomes an empty list so the field is always an array.
 */
function splitList(v: unknown): unknown {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    return v
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return v;
}

const zBool = z.preprocess(coerceBool, z.boolean());
/** A custom authentication extension callout URL: absolute, `http:` or `https:`. */
const zCalloutUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'must be an http: or https: URL')
  .optional();
const zInt = (min: number, max?: number) => {
  let schema = z.number().int().min(min);
  if (max !== undefined) schema = schema.max(max);
  return z.preprocess(coerceNum, schema);
};

/**
 * Schema for the merged raw config (defaults < config file < env). Values may arrive as
 * strings (env) or native types (file/defaults); preprocessors normalize them. Any failure
 * here aborts startup with the offending key(s) named (fail-fast).
 */
export const RawConfigSchema = z
  .object({
    host: z.string().min(1),
    port: zInt(1, 65535),
    tenantId: z.string().regex(GUID_RE, 'must be a GUID'),
    issuer: z.string().url().optional(),
    publicOrigin: z.string().url().optional(),
    baseDomain: z.string().min(1),
    localDomains: z.preprocess(splitList, z.array(z.string().min(1))),
    loginOrigin: z.string().url().optional(),
    portalOrigin: z.string().url().optional(),
    graphOrigin: z.string().url().optional(),
    originMode: z.enum(ORIGIN_MODES),
    dbPath: z.string().min(1),
    tlsEnabled: zBool,
    tlsCertPath: z.string().min(1).optional(),
    tlsKeyPath: z.string().min(1).optional(),
    tlsCertDir: z.string().min(1),
    requirePassword: zBool,
    selfServiceSignUp: zBool,
    passwordReset: zBool,
    logoutRedirect: zBool,
    nativeAuth: zBool,
    graphWrites: zBool,
    seedOnStart: zBool.optional(),
    seedFile: z.string().min(1).optional(),
    otpSendCalloutUrl: zCalloutUrl,
    otpSendCalloutResource: z.string().min(1).optional(),
    otpSendCalloutTimeoutMs: zInt(200, 2000),
    otpSendCalloutMaxRetries: zInt(0, 1),
    tokenIssuanceCalloutUrl: zCalloutUrl,
    tokenIssuanceCalloutResource: z.string().min(1).optional(),
    tokenIssuanceCalloutTimeoutMs: zInt(200, 2000),
    tokenIssuanceCalloutMaxRetries: zInt(0, 1),
    tokenIssuanceCalloutAppIds: z.preprocess(splitList, z.array(z.string().min(1))),
    attributeCollectionStartUrl: zCalloutUrl,
    attributeCollectionSubmitUrl: zCalloutUrl,
    attributeCollectionCalloutResource: z.string().min(1).optional(),
    attributeCollectionCalloutTimeoutMs: zInt(200, 2000),
    attributeCollectionCalloutMaxRetries: zInt(0, 1),
    attributeCollectionCalloutAppIds: z.preprocess(splitList, z.array(z.string().min(1))),
    tokenLifetimeAuthCode: zInt(1),
    tokenLifetimeId: zInt(1),
    tokenLifetimeAccess: zInt(1),
    tokenLifetimeRefresh: zInt(1),
    tokenLifetimeDeviceCode: zInt(1),
    deviceCodeInterval: zInt(1),
    graphResourceId: z.string().min(1),
    groupOverageLimit: zInt(1),
    logLevel: z.enum(LOG_LEVELS),
    configFile: z.string().min(1),
    nodeEnv: z.enum(NODE_ENVS),
  })
  .superRefine((v, ctx) => {
    const callouts = [
      ['OTP_SEND_CALLOUT_URL', v.otpSendCalloutUrl, 'otpSendCalloutResource'],
      ['TOKEN_ISSUANCE_CALLOUT_URL', v.tokenIssuanceCalloutUrl, 'tokenIssuanceCalloutResource'],
    ] as const;
    for (const [urlEnv, url, resourceKey] of callouts) {
      if (url !== undefined && v[resourceKey] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [resourceKey],
          message: `required when ${urlEnv} is set (app id or app id URI of the receiver)`,
        });
      }
    }
    if (
      (v.attributeCollectionStartUrl !== undefined ||
        v.attributeCollectionSubmitUrl !== undefined) &&
      v.attributeCollectionCalloutResource === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['attributeCollectionCalloutResource'],
        message:
          'required when ATTRIBUTE_COLLECTION_START_URL or ATTRIBUTE_COLLECTION_SUBMIT_URL is set (app id or app id URI of the receiver)',
      });
    }
    const hasCert = v.tlsCertPath !== undefined;
    const hasKey = v.tlsKeyPath !== undefined;
    if (hasCert !== hasKey) {
      const missing = hasCert ? 'tlsKeyPath' : 'tlsCertPath';
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [missing],
        message: 'TLS_CERT and TLS_KEY must both be set or both unset',
      });
    }
  });

export type RawConfig = z.infer<typeof RawConfigSchema>;

export type LogLevel = (typeof LOG_LEVELS)[number];
export type NodeEnv = (typeof NODE_ENVS)[number];

/** The settings every custom authentication extension callout has. */
export interface CalloutEndpoint {
  readonly url: string;
  /** App id (GUID) or app id URI of the receiver's app registration (the token audience). */
  readonly resource: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
}

/** The validated, frozen configuration consumed by the whole app via `app.config`. */
export interface Config {
  readonly host: string;
  readonly port: number;
  readonly tenantId: string;
  /** `https` or `http`, derived from `tls.enabled`. */
  readonly scheme: 'https' | 'http';
  /** Token `iss` / discovery `issuer`. Derived unless overridden. */
  readonly issuer: string;
  /**
   * Base origin for endpoint URLs. Retained for back-compat; equals `origins.login` unless a
   * legacy `PUBLIC_ORIGIN` collapses every origin to a single host.
   */
  readonly publicOrigin: string;
  /** Base domain the subdomain origins are derived from (default `entra.localhost`). */
  readonly baseDomain: string;
  /** Extra apex domains included in the cert SANs and the hosts-file block. */
  readonly localDomains: readonly string[];
  /** Per-surface advertised origins, routed by `Host` header onto the one shared listener. */
  readonly origins: {
    /** STS: discovery, JWKS, authorize, token, devicecode, logout. */
    readonly login: string;
    /** Admin portal SPA + Admin REST API + `/health`. */
    readonly portal: string;
    /** Graph API + OIDC `userinfo`. */
    readonly graph: string;
  };
  readonly dbPath: string;
  readonly tls: {
    readonly enabled: boolean;
    readonly certPath?: string;
    readonly keyPath?: string;
    readonly certDir: string;
  };
  readonly requirePassword: boolean;
  /** Offer self-service sign-up (`prompt=create`, "No account? Create one") on the sign-in page. */
  readonly selfServiceSignUp: boolean;
  /** Offer "Forgot password?" (simulated e-mail code + new password); needs `requirePassword`. */
  readonly passwordReset: boolean;
  /** When true, /logout 302-redirects to a validated `post_logout_redirect_uri` (default false). */
  readonly logoutRedirect: boolean;
  /** Entra External ID native authentication API (/initiate, /challenge, password and oob grants); default false. */
  readonly nativeAuth: boolean;
  /** Microsoft Graph user writes (POST/PATCH/DELETE users, revokeSignInSessions, `$batch`); default false. */
  readonly graphWrites: boolean;
  readonly seedOnStart?: boolean;
  /** Absolute path of the declarative directory file (`SEED_FILE`), when configured. */
  readonly seedFile?: string;
  /** The validated, normalized directory file (present iff `seedFile` is set). */
  readonly directory?: ResolvedDirectory;
  /** OnOtpSend custom authentication extension callout; present iff `OTP_SEND_CALLOUT_URL` is set. */
  readonly otpSendCallout?: CalloutEndpoint;
  /**
   * OnTokenIssuanceStart custom claims provider callout; present iff `TOKEN_ISSUANCE_CALLOUT_URL`
   * is set.
   */
  readonly tokenIssuanceCallout?: CalloutEndpoint & {
    /** Client app ids the callout applies to (case-insensitive); empty means every app. */
    readonly appIds: readonly string[];
  };
  /**
   * OnAttributeCollectionStart / OnAttributeCollectionSubmit callouts of the sign-up; present iff
   * `ATTRIBUTE_COLLECTION_START_URL` or `ATTRIBUTE_COLLECTION_SUBMIT_URL` is set.
   */
  readonly attributeCollectionCallout?: {
    readonly start?: CalloutEndpoint;
    readonly submit?: CalloutEndpoint;
    /** Client app ids the callouts apply to (case-insensitive); empty means every app. */
    readonly appIds: readonly string[];
  };
  readonly tokenLifetimes: {
    readonly authCode: number;
    readonly idToken: number;
    readonly accessToken: number;
    readonly refreshToken: number;
    readonly deviceCode: number;
  };
  readonly deviceCodeInterval: number;
  readonly graphResourceId: string;
  /** Maximum number of `groups` emitted in a JWT before switching to the overage claim payload. */
  readonly groupOverageLimit: number;
  readonly logLevel: LogLevel;
  readonly configFile: string;
  readonly nodeEnv: NodeEnv;
}

/** Assemble + freeze the public Config from a validated raw config, deriving issuer/origins. */
export function assembleConfig(raw: RawConfig, directory?: ResolvedDirectory): Config {
  const scheme: 'https' | 'http' = raw.tlsEnabled ? 'https' : 'http';

  // Per-surface origin precedence: explicit per-surface override > legacy PUBLIC_ORIGIN
  // collapse > `ORIGIN_MODE=compat` loopback collapse > derived `<surface>.<baseDomain>:<port>`.
  const subdomainOrigin = (sub: string): string =>
    `${scheme}://${sub}.${raw.baseDomain}:${raw.port}`;
  // `compat` (the Docker image default) collapses every surface onto the loopback host, derived
  // from PORT so a `-e PORT=…` override stays correct; explicit origins still win over it.
  const compatOrigin =
    raw.originMode === 'compat' ? `${scheme}://localhost:${raw.port}` : undefined;
  const origins = Object.freeze({
    login: raw.loginOrigin ?? raw.publicOrigin ?? compatOrigin ?? subdomainOrigin('login'),
    portal: raw.portalOrigin ?? raw.publicOrigin ?? compatOrigin ?? subdomainOrigin('portal'),
    graph: raw.graphOrigin ?? raw.publicOrigin ?? compatOrigin ?? subdomainOrigin('graph'),
  });
  const publicOrigin = origins.login;
  const issuer = raw.issuer ?? `${origins.login}/${raw.tenantId}/v2.0`;

  const config: Config = {
    host: raw.host,
    port: raw.port,
    tenantId: raw.tenantId,
    scheme,
    issuer,
    publicOrigin,
    baseDomain: raw.baseDomain,
    localDomains: Object.freeze([...raw.localDomains]),
    origins,
    dbPath: raw.dbPath,
    tls: Object.freeze({
      enabled: raw.tlsEnabled,
      ...(raw.tlsCertPath !== undefined ? { certPath: raw.tlsCertPath } : {}),
      ...(raw.tlsKeyPath !== undefined ? { keyPath: raw.tlsKeyPath } : {}),
      certDir: raw.tlsCertDir,
    }),
    requirePassword: raw.requirePassword,
    selfServiceSignUp: raw.selfServiceSignUp,
    passwordReset: raw.passwordReset,
    logoutRedirect: raw.logoutRedirect,
    nativeAuth: raw.nativeAuth,
    graphWrites: raw.graphWrites,
    ...(raw.seedOnStart !== undefined ? { seedOnStart: raw.seedOnStart } : {}),
    ...(raw.seedFile !== undefined ? { seedFile: raw.seedFile } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(raw.otpSendCalloutUrl !== undefined && raw.otpSendCalloutResource !== undefined
      ? {
          otpSendCallout: Object.freeze({
            url: raw.otpSendCalloutUrl,
            resource: raw.otpSendCalloutResource,
            timeoutMs: raw.otpSendCalloutTimeoutMs,
            maxRetries: raw.otpSendCalloutMaxRetries,
          }),
        }
      : {}),
    ...(raw.tokenIssuanceCalloutUrl !== undefined && raw.tokenIssuanceCalloutResource !== undefined
      ? {
          tokenIssuanceCallout: Object.freeze({
            url: raw.tokenIssuanceCalloutUrl,
            resource: raw.tokenIssuanceCalloutResource,
            timeoutMs: raw.tokenIssuanceCalloutTimeoutMs,
            maxRetries: raw.tokenIssuanceCalloutMaxRetries,
            appIds: Object.freeze([...raw.tokenIssuanceCalloutAppIds]),
          }),
        }
      : {}),
    ...(raw.attributeCollectionCalloutResource !== undefined &&
    (raw.attributeCollectionStartUrl !== undefined ||
      raw.attributeCollectionSubmitUrl !== undefined)
      ? {
          attributeCollectionCallout: Object.freeze({
            ...(raw.attributeCollectionStartUrl !== undefined
              ? {
                  start: Object.freeze({
                    url: raw.attributeCollectionStartUrl,
                    resource: raw.attributeCollectionCalloutResource,
                    timeoutMs: raw.attributeCollectionCalloutTimeoutMs,
                    maxRetries: raw.attributeCollectionCalloutMaxRetries,
                  }),
                }
              : {}),
            ...(raw.attributeCollectionSubmitUrl !== undefined
              ? {
                  submit: Object.freeze({
                    url: raw.attributeCollectionSubmitUrl,
                    resource: raw.attributeCollectionCalloutResource,
                    timeoutMs: raw.attributeCollectionCalloutTimeoutMs,
                    maxRetries: raw.attributeCollectionCalloutMaxRetries,
                  }),
                }
              : {}),
            appIds: Object.freeze([...raw.attributeCollectionCalloutAppIds]),
          }),
        }
      : {}),
    tokenLifetimes: Object.freeze({
      authCode: raw.tokenLifetimeAuthCode,
      idToken: raw.tokenLifetimeId,
      accessToken: raw.tokenLifetimeAccess,
      refreshToken: raw.tokenLifetimeRefresh,
      deviceCode: raw.tokenLifetimeDeviceCode,
    }),
    deviceCodeInterval: raw.deviceCodeInterval,
    graphResourceId: raw.graphResourceId,
    groupOverageLimit: raw.groupOverageLimit,
    logLevel: raw.logLevel,
    configFile: raw.configFile,
    nodeEnv: raw.nodeEnv,
  };

  return Object.freeze(config);
}
