import {
  extensionWireName,
  isValueOfType,
  parseExtensionWireName,
} from '../config/customAttributes.js';
import { resolveTenantDomain, type ResolvedUserFlow } from '../config/directoryFile.js';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import { transaction } from '../store/db.js';
import type { CustomAttributeValue, User } from '../store/types.js';

/**
 * Helpers for External ID-style user flows (spec 2026-12-05_40-external-id-ciam-directory): which flow an app uses, the
 * `extension_<appId>_<Name>` wire names of custom attributes, attribute validation and the shared
 * "create a user from the attributes a flow collects" operation (native auth calls it later).
 * Tenant-level schema is read from `config.directory`; nothing is stored in tables.
 */

type DirectoryConfig = Pick<Config, 'tenantId' | 'directory'>;

/** The user flow `appId` signs users up with, if the directory file assigns it to one. */
export function flowForApp(
  config: Pick<Config, 'directory'>,
  appId: string,
): ResolvedUserFlow | undefined {
  const id = appId.toLowerCase();
  return config.directory?.userFlows.find((f) => f.applications.includes(id));
}

/**
 * The user flow assumed for an app that is in no flow (native sign-up only): collects `givenName`
 * and `surname`; the display name is "given surname".
 */
export const DEFAULT_USER_FLOW: ResolvedUserFlow = Object.freeze<ResolvedUserFlow>({
  id: 'default',
  signInMethod: 'emailPassword',
  displayName: 'Default sign-up',
  applications: [],
  attributes: [
    { name: 'givenName', dataType: 'string', custom: false },
    { name: 'surname', dataType: 'string', custom: false },
  ],
  identityProviders: [],
});

/** The flow `appId` signs up with: its own, else {@link DEFAULT_USER_FLOW}. */
export function signUpFlowFor(config: Pick<Config, 'directory'>, appId: string): ResolvedUserFlow {
  return flowForApp(config, appId) ?? DEFAULT_USER_FLOW;
}

/**
 * Wire name of the custom attribute `name`: `extension_<extensionAppIdWithoutDashes>_<Name>`.
 * `undefined` when the directory declares no `extensionAppId`.
 */
export function extensionName(config: Pick<Config, 'directory'>, name: string): string | undefined {
  const extensionAppId = config.directory?.extensionAppId;
  return extensionAppId ? extensionWireName(extensionAppId, name) : undefined;
}

/**
 * Reverse of {@link extensionName}: the declared attribute's spelling (matched case-insensitively),
 * or `undefined` for a foreign prefix or an undeclared attribute.
 */
export function parseExtensionName(
  config: Pick<Config, 'directory'>,
  wireName: string,
): string | undefined {
  return parseExtensionWireName(config.directory, wireName);
}

/** The name a flow attribute travels under: `extension_<…>_<Name>` for custom, the plain name else. */
export function attributeWireName(
  config: Pick<Config, 'directory'>,
  attr: { name: string; custom: boolean },
): string {
  return attr.custom ? (extensionName(config, attr.name) ?? attr.name) : attr.name;
}

export interface AttributeValidation {
  /** Attributes with a wrong type or value (or that the flow does not collect). */
  invalid: string[];
  /** Flow attributes that are absent (or a required boolean that is not `true`). */
  missing: string[];
}

/**
 * Check `values` (keyed by short attribute name) against `flow`: every flow attribute is required
 * (a required boolean must be `true`, as for a consent checkbox), values must match the declared
 * type (`int64` within range) and attributes the flow does not collect are invalid.
 */
export function validateAttributes(
  flow: ResolvedUserFlow,
  values: Record<string, unknown>,
): AttributeValidation {
  const invalid: string[] = [];
  const missing: string[] = [];
  const known = new Set(flow.attributes.map((a) => a.name));
  for (const key of Object.keys(values)) {
    if (!known.has(key)) invalid.push(key);
  }
  for (const attr of flow.attributes) {
    const value = values[attr.name];
    if (value === undefined || value === null || value === '') {
      missing.push(attr.name);
    } else if (!isValueOfType(attr.dataType, value)) {
      invalid.push(attr.name);
    } else if (attr.dataType === 'boolean' && value !== true) {
      missing.push(attr.name);
    }
  }
  return { invalid, missing };
}

/** The attributes do not satisfy the flow (see {@link validateAttributes}). */
export class UserFlowAttributesError extends Error {
  readonly invalid: string[];
  readonly missing: string[];
  constructor(result: AttributeValidation) {
    super(
      `Attributes rejected: invalid [${result.invalid.join(', ')}], missing [${result.missing.join(', ')}]`,
    );
    this.name = 'UserFlowAttributesError';
    this.invalid = result.invalid;
    this.missing = result.missing;
  }
}

/** A user with the same e-mail address / sign-in name already exists. */
export class UserAlreadyExistsError extends Error {
  readonly email: string;
  constructor(email: string) {
    super(`A user with sign-in name '${email}' already exists.`);
    this.name = 'UserAlreadyExistsError';
    this.email = email;
  }
}

/** The e-mail address is empty or not an address. */
export class InvalidEmailError extends Error {
  constructor(email: string) {
    super(`'${email}' is not a valid e-mail address.`);
    this.name = 'InvalidEmailError';
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LENIENT_EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

/** Whether `email` (already trimmed) is an address {@link createUserFromFlow} accepts. */
export function isValidEmail(email: string): boolean {
  return EMAIL_RE.test(email);
}

/** Whether a user (UPN or `mail`) or a sign-in identity already holds `email`. */
export function emailTaken(store: Store, email: string): boolean {
  return Boolean(store.users.findByEmail(email) || store.users.findBySignInName(email));
}

/** SQLITE_CONSTRAINT_UNIQUE */
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/** Whether `err` is a SQLite UNIQUE constraint violation. */
export function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    (err as { errcode?: unknown }).errcode === SQLITE_CONSTRAINT_UNIQUE ||
    err.message.startsWith('UNIQUE')
  );
}

export interface CreateUserFromFlowInput {
  /** The verified e-mail address: becomes the UPN, `mail` and an `emailAddress` identity. */
  email: string;
  /** Attribute values keyed by short name; must satisfy the flow. */
  attributes: Record<string, unknown>;
  /** Plaintext password (hashed before storage); omitted for a password-less account. */
  password?: string | null;
  /** Pre-computed `hashPassword` output (stored as is); wins over `password`. */
  passwordHash?: string | null;
  /**
   * Accept a dotless domain (`alice@localhost`): the caller has already validated the address with
   * its own, looser rule (the hosted sign-up's e-mail step). Native sign-up and Graph leave it off.
   */
  allowDotlessEmail?: boolean;
}

/**
 * Create a user from the attributes `flow` collects, together with an `emailAddress` identity
 * (issuer = tenant domain), atomically. Built-in attributes fill the profile; custom attributes
 * are stored as such. Throws {@link UserFlowAttributesError} for attributes that fail
 * {@link validateAttributes}, {@link InvalidEmailError} for a malformed address and
 * {@link UserAlreadyExistsError} when it is taken: a user with that UPN or `mail` (any case) or an
 * identity with that name exists (checked up front and mapped from a UNIQUE violation, so a
 * replayed final step is not a 500).
 */
export function createUserFromFlow(
  store: Store,
  config: DirectoryConfig,
  flow: ResolvedUserFlow,
  input: CreateUserFromFlowInput,
): User {
  const email = input.email.trim().toLowerCase();
  const emailOk = input.allowDotlessEmail ? LENIENT_EMAIL_RE.test(email) : isValidEmail(email);
  if (!emailOk) throw new InvalidEmailError(input.email);
  const result = validateAttributes(flow, input.attributes);
  if (result.invalid.length > 0 || result.missing.length > 0) {
    throw new UserFlowAttributesError(result);
  }
  if (emailTaken(store, email)) {
    throw new UserAlreadyExistsError(email);
  }

  const str = (name: string): string | null => {
    const v = input.attributes[name];
    return typeof v === 'string' && v !== '' ? v : null;
  };
  const givenName = str('givenName');
  const surname = str('surname');
  const displayName =
    str('displayName') ?? ([givenName, surname].filter(Boolean).join(' ') || email);
  const custom: Record<string, CustomAttributeValue> = {};
  for (const attr of flow.attributes) {
    if (attr.custom) custom[attr.name] = input.attributes[attr.name] as CustomAttributeValue;
  }

  try {
    return transaction(store.db, () => {
      const user = store.users.create({
        tenantId: config.tenantId,
        userPrincipalName: email,
        mail: email,
        displayName,
        givenName,
        surname,
        accountEnabled: true,
        customAttributes: custom,
        ...(input.passwordHash ? { passwordHash: input.passwordHash } : {}),
        ...(input.password ? { password: input.password } : {}),
      });
      store.users.replaceIdentities(user.id, [
        {
          signInType: 'emailAddress',
          issuer: resolveTenantDomain(config.directory, config.tenantId),
          issuerAssignedId: email,
        },
      ]);
      return user;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserAlreadyExistsError(email);
    throw err;
  }
}

/** Whether `appId` belongs to a user flow whose sign-in method is the e-mail one-time passcode. */
export function usesEmailOtp(config: Pick<Config, 'directory'>, appId: string): boolean {
  return flowForApp(config, appId)?.signInMethod === 'emailOtp';
}

/**
 * Whether a sign-up for `appId` asks for a password: `REQUIRE_PASSWORD` is on and the app's user
 * flow does not sign in by e-mail one-time passcode (such an account never uses a password).
 */
export function signUpCollectsPassword(
  config: Pick<Config, 'directory' | 'requirePassword'>,
  appId: string,
): boolean {
  return config.requirePassword && !usesEmailOtp(config, appId);
}
