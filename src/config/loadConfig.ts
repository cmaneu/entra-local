import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { DEFAULTS } from './defaults.js';
import { DirectoryFileError, loadDirectoryFile, type ResolvedDirectory } from './directoryFile.js';
import { assembleConfig, RawConfigSchema, type Config } from './schema.js';

/** Thrown when config validation fails. Carries the offending keys for fail-fast reporting. */
export class ConfigError extends Error {
  readonly issues: { key: string; message: string }[];
  constructor(issues: { key: string; message: string }[]) {
    const summary = issues.map((i) => `  - ${i.key}: ${i.message}`).join('\n');
    super(`Invalid configuration:\n${summary}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

type FlatRaw = Record<string, unknown>;

/** Keep only defined (non-undefined) entries so later sources only override real values. */
function defined(obj: FlatRaw): FlatRaw {
  const out: FlatRaw = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Map process env → flat raw config keys (only keys that are present). */
function readEnv(env: NodeJS.ProcessEnv): FlatRaw {
  return defined({
    host: env.HOST,
    port: env.PORT,
    tenantId: env.TENANT_ID,
    issuer: env.ISSUER,
    publicOrigin: env.PUBLIC_ORIGIN,
    baseDomain: env.BASE_DOMAIN,
    localDomains: env.LOCAL_DOMAINS,
    loginOrigin: env.LOGIN_ORIGIN,
    portalOrigin: env.PORTAL_ORIGIN,
    graphOrigin: env.GRAPH_ORIGIN,
    originMode: env.ORIGIN_MODE,
    dbPath: env.DB_PATH,
    tlsEnabled: env.TLS_ENABLED,
    tlsCertPath: env.TLS_CERT,
    tlsKeyPath: env.TLS_KEY,
    tlsCertDir: env.TLS_CERT_DIR,
    requirePassword: env.REQUIRE_PASSWORD,
    selfServiceSignUp: env.SELF_SERVICE_SIGNUP,
    passwordReset: env.PASSWORD_RESET,
    logoutRedirect: env.LOGOUT_REDIRECT,
    nativeAuth: env.NATIVE_AUTH,
    graphWrites: env.GRAPH_WRITES,
    seedOnStart: env.SEED_ON_START,
    seedFile: env.SEED_FILE,
    otpSendCalloutUrl: env.OTP_SEND_CALLOUT_URL,
    otpSendCalloutResource: env.OTP_SEND_CALLOUT_RESOURCE,
    otpSendCalloutTimeoutMs: env.OTP_SEND_CALLOUT_TIMEOUT_MS,
    otpSendCalloutMaxRetries: env.OTP_SEND_CALLOUT_MAX_RETRIES,
    tokenIssuanceCalloutUrl: env.TOKEN_ISSUANCE_CALLOUT_URL,
    tokenIssuanceCalloutResource: env.TOKEN_ISSUANCE_CALLOUT_RESOURCE,
    tokenIssuanceCalloutTimeoutMs: env.TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS,
    tokenIssuanceCalloutMaxRetries: env.TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES,
    tokenIssuanceCalloutAppIds: env.TOKEN_ISSUANCE_CALLOUT_APP_IDS,
    attributeCollectionStartUrl: env.ATTRIBUTE_COLLECTION_START_URL,
    attributeCollectionSubmitUrl: env.ATTRIBUTE_COLLECTION_SUBMIT_URL,
    attributeCollectionCalloutResource: env.ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE,
    attributeCollectionCalloutTimeoutMs: env.ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS,
    attributeCollectionCalloutMaxRetries: env.ATTRIBUTE_COLLECTION_CALLOUT_MAX_RETRIES,
    attributeCollectionCalloutAppIds: env.ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS,
    tokenLifetimeAuthCode: env.TOKEN_LIFETIME_AUTH_CODE_SECONDS,
    tokenLifetimeId: env.TOKEN_LIFETIME_ID_SECONDS,
    tokenLifetimeAccess: env.TOKEN_LIFETIME_ACCESS_SECONDS,
    tokenLifetimeRefresh: env.TOKEN_LIFETIME_REFRESH_SECONDS,
    tokenLifetimeDeviceCode: env.TOKEN_LIFETIME_DEVICE_CODE_SECONDS,
    deviceCodeInterval: env.DEVICE_CODE_INTERVAL_SECONDS,
    graphResourceId: env.GRAPH_RESOURCE_ID,
    groupOverageLimit: env.GROUP_OVERAGE_LIMIT,
    logLevel: env.LOG_LEVEL,
    nodeEnv: env.NODE_ENV,
  });
}

/** Shape of the optional JSON config file (all fields optional). */
/** The settings of a custom authentication extension callout block in the config file. */
const zCalloutFile = z.object({
  url: z.unknown(),
  resource: z.unknown(),
  timeoutMs: z.unknown(),
  maxRetries: z.unknown(),
});

const ConfigFileSchema = z
  .object({
    host: z.unknown(),
    port: z.unknown(),
    tenantId: z.unknown(),
    issuer: z.unknown(),
    publicOrigin: z.unknown(),
    baseDomain: z.unknown(),
    localDomains: z.unknown(),
    loginOrigin: z.unknown(),
    portalOrigin: z.unknown(),
    graphOrigin: z.unknown(),
    originMode: z.unknown(),
    dbPath: z.unknown(),
    tls: z
      .object({
        enabled: z.unknown(),
        certPath: z.unknown(),
        keyPath: z.unknown(),
        certDir: z.unknown(),
      })
      .partial()
      .optional(),
    requirePassword: z.unknown(),
    selfServiceSignUp: z.unknown(),
    passwordReset: z.unknown(),
    logoutRedirect: z.unknown(),
    nativeAuth: z.unknown(),
    graphWrites: z.unknown(),
    seedOnStart: z.unknown(),
    seedFile: z.unknown(),
    otpSendCallout: zCalloutFile.partial().optional(),
    tokenIssuanceCallout: zCalloutFile.extend({ appIds: z.unknown() }).partial().optional(),
    attributeCollectionCallout: z
      .object({
        startUrl: z.unknown(),
        submitUrl: z.unknown(),
        resource: z.unknown(),
        timeoutMs: z.unknown(),
        maxRetries: z.unknown(),
        appIds: z.unknown(),
      })
      .partial()
      .optional(),
    tokenLifetimes: z
      .object({
        authCode: z.unknown(),
        idToken: z.unknown(),
        accessToken: z.unknown(),
        refreshToken: z.unknown(),
        deviceCode: z.unknown(),
      })
      .partial()
      .optional(),
    deviceCodeInterval: z.unknown(),
    graphResourceId: z.unknown(),
    groupOverageLimit: z.unknown(),
    logLevel: z.unknown(),
  })
  .partial();

/** Map a parsed config-file object → flat raw config keys (only keys that are present). */
function readConfigFile(env: NodeJS.ProcessEnv): FlatRaw {
  const path = resolve(env.CONFIG_FILE ?? DEFAULTS.configFile);
  if (!existsSync(path)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError([
      { key: 'CONFIG_FILE', message: `failed to parse ${path}: ${(err as Error).message}` },
    ]);
  }

  const file = ConfigFileSchema.parse(parsed);
  const tls = file.tls ?? {};
  const lifetimes = file.tokenLifetimes ?? {};
  const otp = file.otpSendCallout ?? {};
  const tic = file.tokenIssuanceCallout ?? {};
  const acc = file.attributeCollectionCallout ?? {};
  return defined({
    host: file.host,
    port: file.port,
    tenantId: file.tenantId,
    issuer: file.issuer,
    publicOrigin: file.publicOrigin,
    baseDomain: file.baseDomain,
    localDomains: file.localDomains,
    loginOrigin: file.loginOrigin,
    portalOrigin: file.portalOrigin,
    graphOrigin: file.graphOrigin,
    originMode: file.originMode,
    dbPath: file.dbPath,
    tlsEnabled: tls.enabled,
    tlsCertPath: tls.certPath,
    tlsKeyPath: tls.keyPath,
    tlsCertDir: tls.certDir,
    requirePassword: file.requirePassword,
    selfServiceSignUp: file.selfServiceSignUp,
    passwordReset: file.passwordReset,
    logoutRedirect: file.logoutRedirect,
    nativeAuth: file.nativeAuth,
    graphWrites: file.graphWrites,
    seedOnStart: file.seedOnStart,
    seedFile: file.seedFile,
    otpSendCalloutUrl: otp.url,
    otpSendCalloutResource: otp.resource,
    otpSendCalloutTimeoutMs: otp.timeoutMs,
    otpSendCalloutMaxRetries: otp.maxRetries,
    tokenIssuanceCalloutUrl: tic.url,
    tokenIssuanceCalloutResource: tic.resource,
    tokenIssuanceCalloutTimeoutMs: tic.timeoutMs,
    tokenIssuanceCalloutMaxRetries: tic.maxRetries,
    tokenIssuanceCalloutAppIds: tic.appIds,
    attributeCollectionStartUrl: acc.startUrl,
    attributeCollectionSubmitUrl: acc.submitUrl,
    attributeCollectionCalloutResource: acc.resource,
    attributeCollectionCalloutTimeoutMs: acc.timeoutMs,
    attributeCollectionCalloutMaxRetries: acc.maxRetries,
    attributeCollectionCalloutAppIds: acc.appIds,
    tokenLifetimeAuthCode: lifetimes.authCode,
    tokenLifetimeId: lifetimes.idToken,
    tokenLifetimeAccess: lifetimes.accessToken,
    tokenLifetimeRefresh: lifetimes.refreshToken,
    tokenLifetimeDeviceCode: lifetimes.deviceCode,
    deviceCodeInterval: file.deviceCodeInterval,
    graphResourceId: file.graphResourceId,
    groupOverageLimit: file.groupOverageLimit,
    logLevel: file.logLevel,
  });
}

/** env var name for a flat raw key, used when reporting offending keys. */
const FLAT_TO_ENV: Record<string, string> = {
  host: 'HOST',
  port: 'PORT',
  tenantId: 'TENANT_ID',
  issuer: 'ISSUER',
  publicOrigin: 'PUBLIC_ORIGIN',
  baseDomain: 'BASE_DOMAIN',
  localDomains: 'LOCAL_DOMAINS',
  loginOrigin: 'LOGIN_ORIGIN',
  portalOrigin: 'PORTAL_ORIGIN',
  graphOrigin: 'GRAPH_ORIGIN',
  originMode: 'ORIGIN_MODE',
  dbPath: 'DB_PATH',
  tlsEnabled: 'TLS_ENABLED',
  tlsCertPath: 'TLS_CERT',
  tlsKeyPath: 'TLS_KEY',
  tlsCertDir: 'TLS_CERT_DIR',
  requirePassword: 'REQUIRE_PASSWORD',
  selfServiceSignUp: 'SELF_SERVICE_SIGNUP',
  passwordReset: 'PASSWORD_RESET',
  logoutRedirect: 'LOGOUT_REDIRECT',
  nativeAuth: 'NATIVE_AUTH',
  graphWrites: 'GRAPH_WRITES',
  seedOnStart: 'SEED_ON_START',
  seedFile: 'SEED_FILE',
  otpSendCalloutUrl: 'OTP_SEND_CALLOUT_URL',
  otpSendCalloutResource: 'OTP_SEND_CALLOUT_RESOURCE',
  otpSendCalloutTimeoutMs: 'OTP_SEND_CALLOUT_TIMEOUT_MS',
  otpSendCalloutMaxRetries: 'OTP_SEND_CALLOUT_MAX_RETRIES',
  tokenIssuanceCalloutUrl: 'TOKEN_ISSUANCE_CALLOUT_URL',
  tokenIssuanceCalloutResource: 'TOKEN_ISSUANCE_CALLOUT_RESOURCE',
  tokenIssuanceCalloutTimeoutMs: 'TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS',
  tokenIssuanceCalloutMaxRetries: 'TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES',
  tokenIssuanceCalloutAppIds: 'TOKEN_ISSUANCE_CALLOUT_APP_IDS',
  attributeCollectionStartUrl: 'ATTRIBUTE_COLLECTION_START_URL',
  attributeCollectionSubmitUrl: 'ATTRIBUTE_COLLECTION_SUBMIT_URL',
  attributeCollectionCalloutResource: 'ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE',
  attributeCollectionCalloutTimeoutMs: 'ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS',
  attributeCollectionCalloutMaxRetries: 'ATTRIBUTE_COLLECTION_CALLOUT_MAX_RETRIES',
  attributeCollectionCalloutAppIds: 'ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS',
  tokenLifetimeAuthCode: 'TOKEN_LIFETIME_AUTH_CODE_SECONDS',
  tokenLifetimeId: 'TOKEN_LIFETIME_ID_SECONDS',
  tokenLifetimeAccess: 'TOKEN_LIFETIME_ACCESS_SECONDS',
  tokenLifetimeRefresh: 'TOKEN_LIFETIME_REFRESH_SECONDS',
  tokenLifetimeDeviceCode: 'TOKEN_LIFETIME_DEVICE_CODE_SECONDS',
  deviceCodeInterval: 'DEVICE_CODE_INTERVAL_SECONDS',
  graphResourceId: 'GRAPH_RESOURCE_ID',
  groupOverageLimit: 'GROUP_OVERAGE_LIMIT',
  logLevel: 'LOG_LEVEL',
  configFile: 'CONFIG_FILE',
  nodeEnv: 'NODE_ENV',
};

/**
 * Load + validate configuration. Precedence (highest first): env > config file > defaults.
 * Throws {@link ConfigError} (naming offending keys) on any validation failure — callers
 * should treat this as fail-fast (non-zero exit, no partial boot).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const fileValues = readConfigFile(env);
  const envValues = readEnv(env);
  const merged: FlatRaw = {
    ...DEFAULTS,
    ...fileValues,
    ...envValues,
    configFile: resolve(env.CONFIG_FILE ?? DEFAULTS.configFile),
    nodeEnv: env.NODE_ENV ?? DEFAULTS.nodeEnv,
  };

  const issues: { key: string; message: string }[] = [];

  // An empty callout URL or resource (OTP send, token issuance) counts as unset (like SEED_FILE).
  for (const key of [
    'otpSendCalloutUrl',
    'otpSendCalloutResource',
    'tokenIssuanceCalloutUrl',
    'tokenIssuanceCalloutResource',
    'attributeCollectionStartUrl',
    'attributeCollectionSubmitUrl',
    'attributeCollectionCalloutResource',
  ]) {
    const value = merged[key];
    if (typeof value === 'string' && value.trim() === '') delete merged[key];
  }

  // Declarative directory file (SEED_FILE): resolved like CONFIG_FILE, validated here so a bad file
  // fails fast with the JSON path of each problem. An empty value counts as unset.
  let directory: ResolvedDirectory | undefined;
  if (typeof merged.seedFile === 'string' && merged.seedFile.trim() === '') {
    delete merged.seedFile;
  }
  if (typeof merged.seedFile === 'string') {
    const seedFilePath = resolve(merged.seedFile);
    merged.seedFile = seedFilePath;
    try {
      directory = loadDirectoryFile(seedFilePath);
    } catch (err) {
      if (!(err instanceof DirectoryFileError)) throw err;
      for (const issue of err.issues) {
        issues.push({
          key: issue.path ? `SEED_FILE:${issue.path}` : 'SEED_FILE',
          message: issue.message,
        });
      }
    }
  }

  // tenant.id supplies the tenant id only when neither TENANT_ID nor config tenantId is set;
  // when both are set they must agree. The configured tenant id keeps the spelling the operator
  // used (existing databases store it verbatim); only this comparison is case-insensitive.
  const fileTenantId = directory?.tenant.id;
  if (fileTenantId !== undefined) {
    const explicit = envValues.tenantId ?? fileValues.tenantId;
    if (explicit === undefined) {
      merged.tenantId = fileTenantId;
    } else {
      const configured = String(explicit).toLowerCase();
      if (configured !== fileTenantId) {
        issues.push({
          key: 'SEED_FILE:tenant.id',
          message:
            `'${fileTenantId}' does not match the configured tenant id '${configured}' ` +
            '(TENANT_ID / config tenantId); remove one of them or make them equal',
        });
      }
    }
  }

  const result = RawConfigSchema.safeParse(merged);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const flatKey = String(issue.path[0] ?? '(root)');
      issues.push({ key: FLAT_TO_ENV[flatKey] ?? flatKey, message: issue.message });
    }
  }
  if (issues.length > 0 || !result.success) throw new ConfigError(issues);

  return assembleConfig(result.data, directory);
}
