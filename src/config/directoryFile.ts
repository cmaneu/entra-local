import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  GROUP_MEMBERSHIP_CLAIMS_VALUES,
  SIGN_IN_TYPES,
  type AccessTokenVersion,
  type CustomAttributeValue,
  type GroupMembershipClaims,
  type OptionalClaim,
  type SignInType,
} from '../store/types.js';
import { isSupportedOptionalClaim } from '../tokens/tokenConfig.js';
import {
  BUILT_IN_ATTRIBUTES,
  CUSTOM_ATTRIBUTE_DATA_TYPES,
  isValueOfType,
  type CustomAttributeDataType,
} from './customAttributes.js';
import { GUID_RE } from './schema.js';

/**
 * Declarative directory file (`SEED_FILE`, format `version: 1`). The zod schemas below are strict
 * everywhere (unknown keys are errors) and mirror the store types / admin DTOs. `parseDirectory`
 * validates + normalizes (lower-cased ids, deterministic child ids, epoch-second expiries) into a
 * {@link ResolvedDirectory} that the store applies. The JSON Schema in `schemas/` is kept in step
 * by a unit test.
 */

export const DIRECTORY_FILE_VERSION = 1;

/** A single problem found in a directory file, with the JSON path it applies to. */
export interface DirectoryIssue {
  path: string;
  message: string;
}

/** Thrown by {@link parseDirectory} / {@link loadDirectoryFile}; `loadConfig` rewraps it. */
export class DirectoryFileError extends Error {
  readonly issues: DirectoryIssue[];
  constructor(issues: DirectoryIssue[]) {
    super(issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; '));
    this.name = 'DirectoryFileError';
    this.issues = issues;
  }
}

// --- zod schemas ---------------------------------------------------------------------------------

const zGuid = z.string().regex(GUID_RE, 'must be a GUID');
const zRedirectType = z.enum(['spa', 'web', 'native']);

/** Optional-claim entry (Entra `optionalClaims.{idToken,accessToken}[]` shape). */
const zOptionalClaim = z
  .object({
    name: z.string().min(1),
    essential: z.boolean().optional(),
    source: z.string().nullable().optional(),
    additionalProperties: z.array(z.string()).optional(),
  })
  .strict();

const zCustomAttributeDecl = z
  .object({
    name: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'must start with a letter and use letters, digits or _'),
    dataType: z.enum(CUSTOM_ATTRIBUTE_DATA_TYPES),
  })
  .strict();

const zIdentity = z
  .object({
    signInType: z.enum(SIGN_IN_TYPES),
    issuer: z.string().min(1).optional(),
    issuerAssignedId: z.string().min(1),
  })
  .strict();

const zUserFlow = z
  .object({
    id: z.string().min(1).optional(),
    displayName: z.string().min(1),
    applications: z.array(zGuid).default([]),
    attributes: z.array(z.string().min(1)).default([]),
    signInMethod: z.enum(['emailPassword', 'emailOtp']).default('emailPassword'),
    identityProviders: z.array(z.string().min(1)).default([]),
    mfa: z
      .object({
        required: z.boolean().default(true),
        methods: z
          .array(z.enum(['email']))
          .min(1)
          .default(['email']),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Simulated federated identity providers (see docs/federation.md). */
export const IDENTITY_PROVIDER_TYPES = ['google', 'facebook', 'apple', 'oidc'] as const;
export type IdentityProviderType = (typeof IDENTITY_PROVIDER_TYPES)[number];

const zIdpProfile = z
  .object({
    sub: z.string().min(1),
    email: z.string().email(),
    name: z.string().min(1).optional(),
    givenName: z.string().optional(),
    surname: z.string().optional(),
  })
  .strict();

const zIdentityProvider = z
  .object({
    id: z.string().min(1),
    type: z.enum(IDENTITY_PROVIDER_TYPES),
    displayName: z.string().min(1).optional(),
    issuer: z.string().min(1).optional(),
    profiles: z.array(zIdpProfile).default([]),
  })
  .strict();

const zUser = z
  .object({
    id: zGuid,
    userPrincipalName: z.string().min(1),
    mail: z.string().email().optional(),
    displayName: z.string().min(1),
    givenName: z.string().optional(),
    surname: z.string().optional(),
    password: z.string().min(1).optional(),
    accountEnabled: z.boolean().optional(),
    identities: z.array(zIdentity).default([]),
    customAttributes: z
      .record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
      .default({}),
  })
  .strict();

const zGroup = z
  .object({
    id: zGuid,
    displayName: z.string().min(1),
    description: z.string().optional(),
    members: z.array(zGuid).default([]),
  })
  .strict();

const zSecret = z
  .object({
    id: zGuid.optional(),
    displayName: z.string().min(1),
    value: z.string().min(1).optional(),
    expiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

const zRedirectUri = z
  .object({
    uri: z
      .string()
      .min(1)
      .refine((v) => {
        try {
          new URL(v);
          return true;
        } catch {
          return false;
        }
      }, 'must be an absolute URI (custom schemes such as myapp://auth are allowed)'),
    type: zRedirectType,
  })
  .strict();

const zScope = z
  .object({
    id: zGuid.optional(),
    value: z.string().min(1),
    adminConsentDisplayName: z.string().optional(),
    isEnabled: z.boolean().optional(),
  })
  .strict();

const zAppRole = z
  .object({
    id: zGuid.optional(),
    value: z.string().min(1),
    displayName: z.string().min(1),
    allowedMemberTypes: z.array(z.enum(['User', 'Application'])).min(1),
    isEnabled: z.boolean().optional(),
  })
  .strict();

const zApp = z
  .object({
    appId: zGuid,
    displayName: z.string().min(1),
    isConfidential: z.boolean().default(false),
    appIdUri: z.string().min(1).optional(),
    secrets: z.array(zSecret).default([]),
    redirectUris: z.array(zRedirectUri).default([]),
    scopes: z.array(zScope).default([]),
    appRoles: z.array(zAppRole).default([]),
    optionalClaims: z
      .object({
        idToken: z.array(zOptionalClaim).default([]),
        accessToken: z.array(zOptionalClaim).default([]),
      })
      .strict()
      .default({}),
    groupMembershipClaims: z
      .enum(GROUP_MEMBERSHIP_CLAIMS_VALUES as [GroupMembershipClaims, ...GroupMembershipClaims[]])
      .default('None'),
    groupOverageLimit: z.number().int().min(1).optional(),
    requestedAccessTokenVersion: z
      .union([z.literal(1), z.literal(2)])
      .nullable()
      .optional(),
  })
  .strict();

export const DirectoryFileSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(DIRECTORY_FILE_VERSION),
    includeBuiltInSeed: z.boolean().default(false),
    tenant: z
      .object({
        id: zGuid.optional(),
        displayName: z.string().min(1).optional(),
        domain: z.string().min(1).optional(),
      })
      .strict()
      .default({}),
    extensionAppId: zGuid.optional(),
    customAttributes: z.array(zCustomAttributeDecl).default([]),
    userFlows: z.array(zUserFlow).default([]),
    identityProviders: z.array(zIdentityProvider).default([]),
    users: z.array(zUser).default([]),
    groups: z.array(zGroup).default([]),
    apps: z.array(zApp).default([]),
  })
  .strict();

export type DirectoryFile = z.infer<typeof DirectoryFileSchema>;

/** `idp` claim values of the built-in provider types. */
export const IDP_ISSUERS: Record<Exclude<IdentityProviderType, 'oidc'>, string> = {
  google: 'google.com',
  facebook: 'facebook.com',
  apple: 'appleid.apple.com',
};

const IDP_DEFAULT_DISPLAY_NAMES: Record<IdentityProviderType, string> = {
  google: 'Google',
  facebook: 'Facebook',
  apple: 'Apple',
  oidc: 'Custom OIDC',
};

// --- resolved (normalized) shape -----------------------------------------------------------------

export interface ResolvedUser {
  id: string;
  userPrincipalName: string;
  mail: string | null;
  displayName: string;
  givenName: string | null;
  surname: string | null;
  /** Plaintext dev password; `undefined` keeps any existing hash. */
  password: string | undefined;
  accountEnabled: boolean;
  /** Sign-in identities; an omitted `issuer` is the tenant domain (resolved when applied). */
  identities: {
    signInType: SignInType;
    issuer: string | null;
    issuerAssignedId: string;
  }[];
  customAttributes: Record<string, CustomAttributeValue>;
}

export interface ResolvedGroup {
  id: string;
  displayName: string;
  description: string | null;
  members: string[];
}

export interface ResolvedSecret {
  id: string;
  displayName: string;
  /** Plaintext dev secret; `undefined` keeps any existing hash. */
  value: string | undefined;
  /** Epoch seconds. */
  expiresAt: number | null;
}

export interface ResolvedApp {
  appId: string;
  displayName: string;
  isConfidential: boolean;
  appIdUri: string | null;
  secrets: ResolvedSecret[];
  redirectUris: { uri: string; type: 'spa' | 'web' | 'native' }[];
  scopes: {
    id: string;
    value: string;
    adminConsentDisplayName: string | null;
    isEnabled: boolean;
  }[];
  appRoles: {
    id: string;
    value: string;
    displayName: string;
    /** Comma-joined, the store's storage format. */
    allowedMemberTypes: string;
    isEnabled: boolean;
  }[];
  optionalClaims: { idToken: OptionalClaim[]; accessToken: OptionalClaim[] };
  groupMembershipClaims: GroupMembershipClaims;
  groupOverageLimit: number | null;
  requestedAccessTokenVersion: AccessTokenVersion | null;
}

/** An attribute a user flow collects, with its declared type (built-ins are `string`). */
export interface ResolvedFlowAttribute {
  name: string;
  dataType: CustomAttributeDataType;
  /** `true` for a declared custom attribute, `false` for givenName / surname / displayName. */
  custom: boolean;
}

/** How the flow's apps sign users in: e-mail + password, or an e-mail one-time passcode. */
export type UserFlowSignInMethod = 'emailPassword' | 'emailOtp';

export interface ResolvedUserFlow {
  id: string;
  signInMethod: UserFlowSignInMethod;
  displayName: string;
  /** Lower-cased app ids (each app is in at most one flow). */
  applications: string[];
  /** All required; the e-mail address is implicit and not listed. */
  attributes: ResolvedFlowAttribute[];
  /** Ids of the declared identity providers the flow offers next to the local account. */
  identityProviders: string[];
  /** Multifactor authentication for the flow's apps; absent when the flow does not set it. */
  mfa?: { required: boolean; methods: 'email'[] };
}

/** A fake profile a simulated identity provider offers. */
export interface ResolvedIdpProfile {
  sub: string;
  email: string;
  name: string;
  givenName: string | null;
  surname: string | null;
}

export interface ResolvedIdentityProvider {
  id: string;
  type: IdentityProviderType;
  displayName: string;
  /** The `idp` claim value and the `issuer` of the federated identities it creates. */
  issuer: string;
  profiles: ResolvedIdpProfile[];
}

export interface ResolvedCustomAttribute {
  name: string;
  dataType: CustomAttributeDataType;
}

export interface ResolvedDirectory {
  /** Absolute path the file was read from (informational). */
  sourcePath: string;
  includeBuiltInSeed: boolean;
  tenant: { id?: string; displayName?: string; domain?: string };
  /** Lower-cased app id that owns the custom attributes (`extension_<id>_<Name>`). */
  extensionAppId: string | null;
  customAttributes: ResolvedCustomAttribute[];
  userFlows: ResolvedUserFlow[];
  identityProviders: ResolvedIdentityProvider[];
  users: ResolvedUser[];
  groups: ResolvedGroup[];
  apps: ResolvedApp[];
  /** Non-fatal findings (for example unsupported optional claim names). */
  warnings: string[];
}

/** The tenant's domain: `tenant.domain` from the file, else `<tenantId>.onmicrosoft.com`. */
export function resolveTenantDomain(
  directory: Pick<ResolvedDirectory, 'tenant'> | undefined,
  tenantId: string,
): string {
  return directory?.tenant.domain ?? `${tenantId}.onmicrosoft.com`;
}

/**
 * The tenant's initial verified domain: `<label>.onmicrosoft.com`, where `<label>` is the first
 * label of `tenant.domain` (what the tenant router also accepts); `<tenantId>.onmicrosoft.com`
 * without a directory domain.
 */
export function initialTenantDomain(
  directory: Pick<ResolvedDirectory, 'tenant'> | undefined,
  tenantId: string,
): string {
  const label = directory?.tenant.domain?.trim().toLowerCase().split('.')[0] ?? '';
  return `${label !== '' ? label : tenantId}.onmicrosoft.com`;
}

// --- deterministic ids ---------------------------------------------------------------------------

/**
 * Derive a stable GUID from SHA-256 of `input`. Used for child ids omitted in the file. Secret ids
 * must be derived from `appId:secret:<displayName>` only — never from the secret value.
 */
export function deterministicGuid(input: string): string {
  const bytes = createHash('sha256').update(input, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; // version 5-style
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export type DirectoryChildKind = 'scope' | 'role' | 'secret';

/** Deterministic child id: SHA-256 of `<appId>:<kind>:<key>` (`key` = value, or secret displayName). */
export function deterministicChildId(appId: string, kind: DirectoryChildKind, key: string): string {
  return deterministicGuid(`${appId.toLowerCase()}:${kind}:${key}`);
}

// --- path helper ---------------------------------------------------------------------------------

/** Format a zod/issue path as `apps[0].scopes[1].value`. */
export function formatPath(path: readonly (string | number)[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out === '' ? seg : `.${seg}`;
  }
  return out;
}

// --- parse + validate ----------------------------------------------------------------------------

/**
 * Validate and normalize an already JSON-parsed directory file. Throws {@link DirectoryFileError}
 * naming the JSON path of every problem found.
 */
export function parseDirectory(raw: unknown, sourcePath = '(inline)'): ResolvedDirectory {
  const parsed = DirectoryFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DirectoryFileError(
      parsed.error.issues.map((i) => ({ path: formatPath(i.path), message: i.message })),
    );
  }
  const file = parsed.data;
  const issues: DirectoryIssue[] = [];
  const warnings: string[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  // Custom attribute declarations
  const extensionAppId = file.extensionAppId?.toLowerCase() ?? null;
  if (file.customAttributes.length > 0 && extensionAppId === null) {
    add('extensionAppId', 'is required when customAttributes are declared');
  }
  const builtIns = new Set<string>(BUILT_IN_ATTRIBUTES.map((n) => n.toLowerCase()));
  const customByName = new Map<string, CustomAttributeDataType>();
  const customNames = new Set<string>();
  const customAttributes: ResolvedCustomAttribute[] = file.customAttributes.map((c, i) => {
    const key = c.name.toLowerCase();
    const path = `customAttributes[${i}].name`;
    if (builtIns.has(key)) add(path, `'${c.name}' is a built-in attribute`);
    if (customNames.has(key)) add(path, `duplicate custom attribute '${c.name}'`);
    customNames.add(key);
    customByName.set(c.name, c.dataType);
    return { name: c.name, dataType: c.dataType };
  });

  // Users. An identity without an issuer uses the tenant domain; when neither tenant.domain nor
  // tenant.id is in the file the default depends on the configured tenant id, which only the apply
  // step knows (it re-checks uniqueness then), so a placeholder that no explicit issuer can equal
  // stands in here.
  const defaultIssuer =
    file.tenant.domain ??
    (file.tenant.id !== undefined
      ? `${file.tenant.id.toLowerCase()}.onmicrosoft.com`
      : '\u0000default-issuer');
  const identityKeys = new Set<string>();
  const userIds = new Set<string>();
  const upns = new Set<string>();
  const users: ResolvedUser[] = file.users.map((u, i) => {
    const id = u.id.toLowerCase();
    if (userIds.has(id)) add(`users[${i}].id`, `duplicate user id '${id}'`);
    userIds.add(id);
    const upn = u.userPrincipalName.toLowerCase();
    if (upns.has(upn)) {
      add(`users[${i}].userPrincipalName`, `duplicate userPrincipalName '${u.userPrincipalName}'`);
    }
    upns.add(upn);

    u.identities.forEach((ident, j) => {
      if (ident.signInType === 'federated' && ident.issuer === undefined) {
        add(
          `users[${i}].identities[${j}].issuer`,
          'is required for a federated identity (the idp)',
        );
      }
      const key = `${(ident.issuer ?? defaultIssuer).toLowerCase()}\u0000${ident.issuerAssignedId.toLowerCase()}`;
      if (identityKeys.has(key)) {
        add(
          `users[${i}].identities[${j}]`,
          `duplicate identity '${ident.issuerAssignedId}' (issuer + issuerAssignedId must be unique)`,
        );
      }
      identityKeys.add(key);
    });
    for (const [name, value] of Object.entries(u.customAttributes)) {
      const path = `users[${i}].customAttributes.${name}`;
      const type = customByName.get(name);
      if (type === undefined) add(path, `'${name}' is not a declared custom attribute`);
      else if (!isValueOfType(type, value)) add(path, `must be a valid ${type} value`);
    }

    return {
      id,
      userPrincipalName: u.userPrincipalName,
      mail: u.mail ?? null,
      displayName: u.displayName,
      givenName: u.givenName ?? null,
      surname: u.surname ?? null,
      password: u.password,
      accountEnabled: u.accountEnabled ?? true,
      identities: u.identities.map((ident) => ({
        signInType: ident.signInType,
        issuer: ident.issuer ?? null,
        issuerAssignedId: ident.issuerAssignedId,
      })),
      customAttributes: u.customAttributes,
    };
  });

  // An identity must not equal another user's UPN: sign-in resolves the UPN first, so it would
  // never be reachable.
  const upnOwner = new Map(users.map((u, i) => [u.userPrincipalName.toLowerCase(), i]));
  file.users.forEach((u, i) => {
    u.identities.forEach((ident, j) => {
      const owner = upnOwner.get(ident.issuerAssignedId.toLowerCase());
      if (owner !== undefined && owner !== i) {
        add(
          `users[${i}].identities[${j}].issuerAssignedId`,
          `'${ident.issuerAssignedId}' is the userPrincipalName of users[${owner}]`,
        );
      }
    });
  });

  // Groups
  const groupIds = new Set<string>();
  const groups: ResolvedGroup[] = file.groups.map((g, i) => {
    const id = g.id.toLowerCase();
    if (groupIds.has(id)) add(`groups[${i}].id`, `duplicate group id '${id}'`);
    groupIds.add(id);
    const seen = new Set<string>();
    const members = g.members.map((m, j) => {
      const member = m.toLowerCase();
      if (!userIds.has(member)) {
        add(`groups[${i}].members[${j}]`, `unknown user id '${member}' (not declared in users)`);
      }
      if (seen.has(member)) add(`groups[${i}].members[${j}]`, `duplicate member '${member}'`);
      seen.add(member);
      return member;
    });
    return { id, displayName: g.displayName, description: g.description ?? null, members };
  });

  // Apps
  const appIds = new Set<string>();
  // Child ids are primary keys of app_scopes / app_roles / app_secrets: unique across ALL apps.
  const globalChildIds: Record<DirectoryChildKind, Set<string>> = {
    scope: new Set(),
    role: new Set(),
    secret: new Set(),
  };
  const appIdUris = new Set<string>();
  const apps: ResolvedApp[] = file.apps.map((a, i) => {
    const appId = a.appId.toLowerCase();
    const base = `apps[${i}]`;
    if (appIds.has(appId)) add(`${base}.appId`, `duplicate appId '${appId}'`);
    appIds.add(appId);
    if (a.appIdUri !== undefined) {
      const key = a.appIdUri.toLowerCase();
      if (appIdUris.has(key)) add(`${base}.appIdUri`, `duplicate appIdUri '${a.appIdUri}'`);
      appIdUris.add(key);
    }
    if (a.scopes.length > 0 && a.appIdUri === undefined) {
      add(`${base}.appIdUri`, 'is required when the app declares scopes');
    }
    if (a.secrets.length > 0 && !a.isConfidential) {
      warnings.push(`${base}.secrets: app '${appId}' declares secrets but isConfidential is false`);
    }

    const childIds = new Set<string>();
    const claimId = (kind: DirectoryChildKind, path: string, id: string): void => {
      if (childIds.has(id)) add(path, `duplicate id '${id}' within app '${appId}'`);
      childIds.add(id);
      if (globalChildIds[kind].has(id)) {
        add(
          path,
          `id '${id}' is already used by a ${kind} of another app (ids must be unique across apps)`,
        );
      }
      globalChildIds[kind].add(id);
    };

    const secretNames = new Set<string>();
    const secrets: ResolvedSecret[] = a.secrets.map((s, j) => {
      const path = `${base}.secrets[${j}]`;
      if (secretNames.has(s.displayName)) {
        add(`${path}.displayName`, `duplicate secret displayName '${s.displayName}'`);
      }
      secretNames.add(s.displayName);
      const id = s.id?.toLowerCase() ?? deterministicChildId(appId, 'secret', s.displayName);
      claimId('secret', `${path}.id`, id);
      return {
        id,
        displayName: s.displayName,
        value: s.value,
        expiresAt: s.expiresAt === undefined ? null : Math.floor(Date.parse(s.expiresAt) / 1000),
      };
    });

    const uris = new Set<string>();
    const redirectUris = a.redirectUris.map((r, j) => {
      if (uris.has(r.uri))
        add(`${base}.redirectUris[${j}].uri`, `duplicate redirect URI '${r.uri}'`);
      uris.add(r.uri);
      return { uri: r.uri, type: r.type };
    });

    const scopeValues = new Set<string>();
    const scopes = a.scopes.map((s, j) => {
      const path = `${base}.scopes[${j}]`;
      if (scopeValues.has(s.value)) add(`${path}.value`, `duplicate scope value '${s.value}'`);
      scopeValues.add(s.value);
      const id = s.id?.toLowerCase() ?? deterministicChildId(appId, 'scope', s.value);
      claimId('scope', `${path}.id`, id);
      return {
        id,
        value: s.value,
        adminConsentDisplayName: s.adminConsentDisplayName ?? null,
        isEnabled: s.isEnabled ?? true,
      };
    });

    const roleValues = new Set<string>();
    const appRoles = a.appRoles.map((r, j) => {
      const path = `${base}.appRoles[${j}]`;
      if (roleValues.has(r.value)) add(`${path}.value`, `duplicate app role value '${r.value}'`);
      roleValues.add(r.value);
      const id = r.id?.toLowerCase() ?? deterministicChildId(appId, 'role', r.value);
      claimId('role', `${path}.id`, id);
      return {
        id,
        value: r.value,
        displayName: r.displayName,
        allowedMemberTypes: [...new Set(r.allowedMemberTypes)].join(','),
        isEnabled: r.isEnabled ?? true,
      };
    });

    for (const kind of ['idToken', 'accessToken'] as const) {
      a.optionalClaims[kind].forEach((c, j) => {
        if (!isSupportedOptionalClaim(kind, c.name, { extensionAppId, customAttributes })) {
          warnings.push(
            `${base}.optionalClaims.${kind}[${j}]: '${c.name}' is not supported by Entra Local ` +
              `(it is stored but never emitted)`,
          );
        }
      });
    }

    return {
      appId,
      displayName: a.displayName,
      isConfidential: a.isConfidential,
      appIdUri: a.appIdUri ?? null,
      secrets,
      redirectUris,
      scopes,
      appRoles,
      optionalClaims: {
        idToken: a.optionalClaims.idToken,
        accessToken: a.optionalClaims.accessToken,
      },
      groupMembershipClaims: a.groupMembershipClaims,
      groupOverageLimit: a.groupOverageLimit ?? null,
      requestedAccessTokenVersion: a.requestedAccessTokenVersion ?? null,
    };
  });

  // Identity providers (referenced by user flows)
  const idpIds = new Set<string>();
  const identityProviders: ResolvedIdentityProvider[] = file.identityProviders.map((d, i) => {
    const base = `identityProviders[${i}]`;
    if (idpIds.has(d.id.toLowerCase()))
      add(`${base}.id`, `duplicate identity provider id '${d.id}'`);
    idpIds.add(d.id.toLowerCase());
    if (d.type === 'oidc' && d.issuer === undefined) {
      add(
        `${base}.issuer`,
        'is required for a custom oidc identity provider (it is the idp claim)',
      );
    }
    if (d.type !== 'oidc' && d.issuer !== undefined) {
      add(`${base}.issuer`, `is fixed for type '${d.type}' and may only be set for oidc`);
    }
    const subs = new Set<string>();
    const profiles = d.profiles.map((p, j) => {
      if (subs.has(p.sub)) add(`${base}.profiles[${j}].sub`, `duplicate sub '${p.sub}'`);
      subs.add(p.sub);
      return {
        sub: p.sub,
        email: p.email.toLowerCase(),
        name: p.name ?? ([p.givenName, p.surname].filter(Boolean).join(' ') || p.email),
        givenName: p.givenName ?? null,
        surname: p.surname ?? null,
      };
    });
    return {
      id: d.id,
      type: d.type,
      displayName: d.displayName ?? IDP_DEFAULT_DISPLAY_NAMES[d.type],
      issuer: d.type === 'oidc' ? (d.issuer ?? '') : IDP_ISSUERS[d.type],
      profiles,
    };
  });

  // User flows (reference apps, so after them)
  const flowIds = new Set<string>();
  const appFlow = new Map<string, string>();
  const userFlows: ResolvedUserFlow[] = file.userFlows.map((f, i) => {
    const base = `userFlows[${i}]`;
    const id = f.id ?? f.displayName;
    if (flowIds.has(id.toLowerCase())) add(`${base}.id`, `duplicate user flow id '${id}'`);
    flowIds.add(id.toLowerCase());
    const applications = f.applications.map((raw, j) => {
      const appId = raw.toLowerCase();
      const path = `${base}.applications[${j}]`;
      if (!appIds.has(appId)) add(path, `unknown app id '${appId}' (not declared in apps)`);
      const other = appFlow.get(appId);
      if (other !== undefined) {
        add(
          path,
          `app '${appId}' is already in user flow '${other}' (an app is in at most one flow)`,
        );
      }
      appFlow.set(appId, id);
      return appId;
    });
    const seen = new Set<string>();
    const attributes = f.attributes.flatMap((name, j): ResolvedFlowAttribute[] => {
      const path = `${base}.attributes[${j}]`;
      const lower = name.toLowerCase();
      if (seen.has(lower)) add(path, `duplicate attribute '${name}'`);
      seen.add(lower);
      const builtIn = BUILT_IN_ATTRIBUTES.find((b) => b.toLowerCase() === lower);
      if (builtIn !== undefined) return [{ name: builtIn, dataType: 'string', custom: false }];
      const custom = customAttributes.find((c) => c.name.toLowerCase() === lower);
      if (custom !== undefined)
        return [{ name: custom.name, dataType: custom.dataType, custom: true }];
      add(
        path,
        `unknown attribute '${name}' (use givenName, surname, displayName or a declared custom attribute)`,
      );
      return [];
    });
    const flowIdps = f.identityProviders.map((raw, j) => {
      const known = identityProviders.find((d) => d.id.toLowerCase() === raw.toLowerCase());
      if (!known) {
        add(
          `${base}.identityProviders[${j}]`,
          `unknown identity provider '${raw}' (not declared in identityProviders)`,
        );
      }
      return known?.id ?? raw;
    });
    return {
      id,
      displayName: f.displayName,
      applications,
      attributes,
      signInMethod: f.signInMethod,
      identityProviders: flowIdps,
      ...(f.mfa !== undefined
        ? { mfa: { required: f.mfa.required, methods: [...new Set(f.mfa.methods)] } }
        : {}),
    };
  });

  if (issues.length > 0) throw new DirectoryFileError(issues);

  return {
    sourcePath,
    includeBuiltInSeed: file.includeBuiltInSeed,
    tenant: {
      ...(file.tenant.id !== undefined ? { id: file.tenant.id.toLowerCase() } : {}),
      ...(file.tenant.displayName !== undefined ? { displayName: file.tenant.displayName } : {}),
      ...(file.tenant.domain !== undefined ? { domain: file.tenant.domain } : {}),
    },
    extensionAppId,
    customAttributes,
    userFlows,
    identityProviders,
    users,
    groups,
    apps,
    warnings,
  };
}

/**
 * Offset of the first JSON syntax error in `text` (or `text.length` when it ends early), found by
 * a minimal validating scan. Needed because newer V8 versions omit the position from the
 * `JSON.parse` message. Returns `undefined` when no error is found.
 */
export function findJsonErrorOffset(text: string): number | undefined {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
  };
  const literal = (word: string): boolean => {
    if (text.startsWith(word, i)) {
      i += word.length;
      return true;
    }
    return false;
  };
  const string = (): boolean => {
    i++; // opening quote
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return true;
      }
      if (c < ' ') return false;
      if (c === '\\') {
        const n = text[i + 1];
        if (n === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) return false;
          i += 6;
        } else if (n !== undefined && '"\\/bfnrt'.includes(n)) i += 2;
        else return false;
      } else i++;
    }
    return false;
  };
  const number = (): boolean => {
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!m) return false;
    i += m[0].length;
    return true;
  };
  const value = (): boolean => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return true;
      }
      for (;;) {
        ws();
        if (text[i] !== '"' || !string()) return false;
        ws();
        if (text[i] !== ':') return false;
        i++;
        if (!value()) return false;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return true;
        }
        return false;
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return true;
      }
      for (;;) {
        if (!value()) return false;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return true;
        }
        return false;
      }
    }
    if (c === '"') return string();
    if (c === 't') return literal('true');
    if (c === 'f') return literal('false');
    if (c === 'n') return literal('null');
    return number();
  };
  const ok = value();
  if (ok) {
    ws();
    return i < text.length ? i : undefined;
  }
  return i;
}

/** " at line L, column C" for a JSON syntax error, from its offset; never file content. */
function jsonErrorLocation(text: string, err: unknown): string {
  const fromMessage = /position ([0-9]+)/.exec(err instanceof Error ? err.message : '');
  const offset = fromMessage ? Number(fromMessage[1]) : findJsonErrorOffset(text);
  if (offset === undefined) return '';
  const before = text.slice(0, Math.min(offset, text.length)).split('\n');
  return ` at line ${before.length}, column ${before[before.length - 1]!.length + 1}`;
}

/** Read, JSON-parse and validate a directory file. Throws {@link DirectoryFileError}. */
export function loadDirectoryFile(path: string): ResolvedDirectory {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new DirectoryFileError([
      { path: '', message: `cannot read ${path}: ${(err as Error).message}` },
    ]);
  }
  // Strip a UTF-8 BOM first so error positions are computed on the same text JSON.parse saw.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    // V8's message can quote a snippet of the file (which may hold credentials): report the
    // position only.
    throw new DirectoryFileError([
      { path: '', message: `invalid JSON in ${path}${jsonErrorLocation(text, err)}` },
    ]);
  }
  return parseDirectory(raw, path);
}
