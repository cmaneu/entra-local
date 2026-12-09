/**
 * Domain types for the store layer. Repositories return these camelCase shapes (never raw rows
 * or password/secret hashes). `*at` fields are integer Unix epoch seconds.
 */

export interface Tenant {
  id: string;
  displayName: string;
  issuer: string;
  createdAt: number;
}

export interface User {
  id: string;
  tenantId: string;
  userPrincipalName: string;
  displayName: string;
  givenName: string | null;
  surname: string | null;
  mail: string | null;
  accountEnabled: boolean;
  /** Whether a password hash is set (the hash itself is never exposed). */
  hasPassword: boolean;
  /**
   * Extension attribute values keyed by short name (for example `Tier`, not
   * `extension_<appId>_Tier`). Empty when none are set.
   */
  customAttributes: Record<string, CustomAttributeValue>;
  createdAt: number;
}

/** Value of a custom (extension) attribute: `string`, `boolean` or an `int64` as a JS number. */
export type CustomAttributeValue = string | boolean | number;

/**
 * Sign-in identity types the emulator accepts. The single list every write path validates against
 * (the database column carries no CHECK, so adding a type such as `federated` is a code change only).
 */
export const SIGN_IN_TYPES = ['emailAddress', 'userName', 'federated'] as const;

export type SignInType = (typeof SIGN_IN_TYPES)[number];

export function isSignInType(value: unknown): value is SignInType {
  return typeof value === 'string' && (SIGN_IN_TYPES as readonly string[]).includes(value);
}

/** A sign-in identity of a user (Graph `objectIdentity`). */
export interface UserIdentity {
  signInType: SignInType;
  issuer: string;
  issuerAssignedId: string;
}

/** An account whose only identities are federated (it signs in at an external provider). */
export function isFederatedOnly(identities: readonly UserIdentity[]): boolean {
  return identities.length > 0 && identities.every((i) => i.signInType === 'federated');
}

export interface NewUser {
  /** Optional explicit id (== oid). Generated when omitted (admin/server-assigned ids). */
  id?: string;
  tenantId: string;
  userPrincipalName: string;
  displayName: string;
  givenName?: string | null;
  surname?: string | null;
  mail?: string | null;
  /** Plaintext password; hashed before storage. */
  password?: string | null;
  /** Pre-computed `hashPassword` output, stored as is; wins over `password`. */
  passwordHash?: string | null;
  accountEnabled?: boolean;
  customAttributes?: Record<string, CustomAttributeValue>;
}

export interface UserUpdate {
  userPrincipalName?: string;
  displayName?: string;
  givenName?: string | null;
  surname?: string | null;
  mail?: string | null;
  /** Plaintext password; hashed before storage. `null` clears the password. */
  password?: string | null;
  accountEnabled?: boolean;
  /** Replaces all custom attribute values (an empty object clears them). */
  customAttributes?: Record<string, CustomAttributeValue>;
}

/** Soft-deleted directory object bookkeeping (no profile data is kept). */
export interface DeletedItem {
  id: string;
  kind: string;
  deletedAt: number;
}

export interface Group {
  id: string;
  tenantId: string;
  displayName: string;
  description: string | null;
  createdAt: number;
}

export interface NewGroup {
  id?: string;
  tenantId: string;
  displayName: string;
  description?: string | null;
}

export interface GroupUpdate {
  displayName?: string;
  description?: string | null;
}

export interface AppRegistration {
  appId: string;
  tenantId: string;
  displayName: string;
  isConfidential: boolean;
  appIdUri: string | null;
  /** Optional-claims configuration (Entra app-manifest shape). Empty collections when unset. */
  optionalClaims: OptionalClaimsConfig;
  /** Group membership claim mode. `None` disables the `groups` claim. */
  groupMembershipClaims: GroupMembershipClaims;
  /** Per-app override of the global group overage limit; `null` uses the configured default. */
  groupOverageLimit: number | null;
  /** `requestedAccessTokenVersion`: 1, 2 or `null` (not set: see `effectiveAccessTokenVersion`). */
  requestedAccessTokenVersion: AccessTokenVersion | null;
  createdAt: number;
}

/** Access-token version an app asks for (Entra `api.requestedAccessTokenVersion`). */
export type AccessTokenVersion = 1 | 2;

/** A single optional claim entry (Entra `optionalClaims.{idToken,accessToken}[]` shape). */
export interface OptionalClaim {
  name: string;
  essential?: boolean;
  source?: string | null;
  additionalProperties?: string[];
}

/** Optional-claims configuration for the supported token collections (SAML is out of scope). */
export interface OptionalClaimsConfig {
  idToken: OptionalClaim[];
  accessToken: OptionalClaim[];
}

/** Supported group-membership claim modes (mirrors the Entra app manifest). */
export type GroupMembershipClaims =
  | 'None'
  | 'SecurityGroup'
  | 'DirectoryRole'
  | 'ApplicationGroup'
  | 'All';

/** The set of valid `groupMembershipClaims` values (for validation + portal option lists). */
export const GROUP_MEMBERSHIP_CLAIMS_VALUES: readonly GroupMembershipClaims[] = [
  'None',
  'SecurityGroup',
  'DirectoryRole',
  'ApplicationGroup',
  'All',
] as const;

/** Token configuration patch shape shared by the model and the admin API. */
export interface TokenConfigUpdate {
  optionalClaims?: OptionalClaimsConfig;
  groupMembershipClaims?: GroupMembershipClaims;
  groupOverageLimit?: number | null;
}

export interface NewApp {
  appId?: string;
  tenantId: string;
  displayName: string;
  isConfidential?: boolean;
  appIdUri?: string | null;
  optionalClaims?: OptionalClaimsConfig;
  groupMembershipClaims?: GroupMembershipClaims;
  groupOverageLimit?: number | null;
  requestedAccessTokenVersion?: AccessTokenVersion | null;
}

export interface AppUpdate {
  displayName?: string;
  isConfidential?: boolean;
  appIdUri?: string | null;
  optionalClaims?: OptionalClaimsConfig;
  groupMembershipClaims?: GroupMembershipClaims;
  groupOverageLimit?: number | null;
  requestedAccessTokenVersion?: AccessTokenVersion | null;
}

export interface ScopeUpdate {
  adminConsentDisplayName?: string | null;
  isEnabled?: boolean;
}

export interface RoleUpdate {
  displayName?: string | null;
  allowedMemberTypes?: string;
  isEnabled?: boolean;
}

export interface RedirectUri {
  id: number;
  appId: string;
  uri: string;
  type: string;
}

/** App secret metadata. The hash is never exposed; the plaintext is returned only once on add. */
export interface AppSecret {
  id: string;
  appId: string;
  displayName: string | null;
  hint: string | null;
  expiresAt: number | null;
  createdAt: number;
}

export interface NewSecret {
  id?: string;
  displayName?: string | null;
  /** Plaintext secret; hashed before storage. */
  plaintext: string;
  expiresAt?: number | null;
}

/** A freshly created secret, including the one-time plaintext (never persisted). */
export interface CreatedSecret extends AppSecret {
  plaintext: string;
}

export interface AppScope {
  id: string;
  appId: string;
  value: string;
  adminConsentDisplayName: string | null;
  isEnabled: boolean;
}

export interface NewScope {
  id?: string;
  value: string;
  adminConsentDisplayName?: string | null;
  isEnabled?: boolean;
}

export interface AppRole {
  id: string;
  appId: string;
  value: string;
  displayName: string | null;
  allowedMemberTypes: string;
  isEnabled: boolean;
}

export interface NewRole {
  id?: string;
  value: string;
  displayName?: string | null;
  allowedMemberTypes?: string;
  isEnabled?: boolean;
}

export interface SigningKey {
  kid: string;
  tenantId: string;
  alg: string;
  publicJwk: string;
  privatePkcs8: string;
  isActive: boolean;
  createdAt: number;
  notAfter: number | null;
}

/** Public projection of a signing key (no private material) for JWKS in #3. */
export interface PublicSigningKey {
  kid: string;
  tenantId: string;
  alg: string;
  publicJwk: string;
  isActive: boolean;
  createdAt: number;
  notAfter: number | null;
}

export interface NewSigningKey {
  kid: string;
  tenantId: string;
  alg?: string;
  publicJwk: string;
  privatePkcs8: string;
  isActive?: boolean;
  notAfter?: number | null;
}

export interface AuthCode {
  code: string;
  appId: string;
  userId: string;
  redirectUri: string;
  scopes: string;
  resource: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  nonce: string | null;
  /** Epoch seconds of the sign-in the code was issued from (`NULL`: unknown). */
  authTime: number | null;
  /** The authorize request carried `max_age`: the ID token carries `auth_time`. */
  authTimeClaim: boolean;
  /** `idp` claim value when the code was issued after a federated sign-in. */
  idp: string | null;
  /** Space-separated `amr` values recorded at sign-in (for example `pwd mfa`), else `null`. */
  amr: string | null;
  expiresAt: number;
  consumed: boolean;
  createdAt: number;
}

export interface NewAuthCode {
  code: string;
  appId: string;
  userId: string;
  redirectUri: string;
  scopes: string;
  resource?: string | null;
  codeChallenge?: string | null;
  codeChallengeMethod?: string | null;
  nonce?: string | null;
  authTime?: number | null;
  authTimeClaim?: boolean;
  idp?: string | null;
  amr?: string | null;
  expiresAt: number;
}

/** Refresh token row. The PK (`tokenHash`) is the SHA-256 of the opaque plaintext token. */
export interface RefreshToken {
  tokenHash: string;
  appId: string;
  userId: string;
  scopes: string;
  resource: string | null;
  /** `idp` claim value of the federated sign-in this token descends from. */
  idp: string | null;
  expiresAt: number;
  rotatedFrom: string | null;
  revoked: boolean;
  createdAt: number;
}

export interface NewRefreshToken {
  /** Opaque plaintext token; stored hashed (SHA-256) as the PK. */
  token: string;
  appId: string;
  userId: string;
  scopes: string;
  resource?: string | null;
  idp?: string | null;
  expiresAt: number;
  /** Prior token hash in a rotation chain. */
  rotatedFrom?: string | null;
}

export interface Session {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  /** `amr` values of the sign-in that established the session; empty when unknown or none. */
  amr: string[];
}

export interface NewSession {
  id?: string;
  userId: string;
  expiresAt: number;
  amr?: readonly string[];
}

/** Device-code lifecycle status (`device_codes.status`). */
export type DeviceCodeStatus = 'pending' | 'approved' | 'denied' | 'expired';

/**
 * Device authorization grant row (RFC 8628, #15). The PK (`deviceCode`) holds the SHA-256 hash of
 * the opaque device code returned to the client; `userCode` is the plaintext human-transcribable
 * code (canonical `XXXX-XXXX` form). `userId` is set when an approver consents.
 */
export interface DeviceCode {
  /** SHA-256 hash of the opaque device code (the PK / lookup key). */
  deviceCode: string;
  userCode: string;
  appId: string;
  userId: string | null;
  /** Space-joined granted scopes captured at the device authorization endpoint. */
  scopes: string;
  status: DeviceCodeStatus;
  interval: number;
  expiresAt: number;
  createdAt: number;
}

export interface NewDeviceCode {
  /** SHA-256 hash of the opaque device code (stored as the PK). */
  deviceCode: string;
  /** Plaintext human user code (canonical `XXXX-XXXX` form). */
  userCode: string;
  appId: string;
  scopes: string;
  interval: number;
  expiresAt: number;
}
