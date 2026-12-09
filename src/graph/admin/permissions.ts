import type { AccessTokenClaims } from '../../tokens/claims.js';

/**
 * Permission checks of the directory-object reads (`/applications`, `/servicePrincipals`,
 * `/identity/*`, `/organization`). Required permissions come from the Microsoft Graph v1.0
 * reference of each operation. Like the user writes, an app-only token (no `oid`) always passes
 * (the emulator issues no app roles), a delegated token needs one of the listed scopes in `scp`.
 */

/** Delegated scopes that read everything in the directory (provisional: Graph grants more). */
const DIRECTORY_READ = [
  'Directory.Read.All',
  'Directory.ReadWrite.All',
  'Directory.AccessAsUser.All',
];

export const GraphPermissions = {
  applications: ['Application.Read.All', 'Application.ReadWrite.All', ...DIRECTORY_READ],
  eventListeners: ['EventListener.Read.All', 'EventListener.ReadWrite.All'],
  identityProviders: ['IdentityProvider.Read.All', 'IdentityProvider.ReadWrite.All'],
  customAuthenticationExtensions: [
    'CustomAuthenticationExtension.Read.All',
    'CustomAuthenticationExtension.ReadWrite.All',
  ],
  /** Full organization object. */
  organization: ['Organization.Read.All', 'Organization.ReadWrite.All', ...DIRECTORY_READ],
  /** `User.Read` reads only `id`, `displayName` and `verifiedDomains` of the organization. */
  organizationLimited: ['User.Read'],
} as const;

/** `true` for an app-only token (no `oid`). */
export function isAppOnly(claims: Pick<AccessTokenClaims, 'oid'>): boolean {
  return claims.oid == null || claims.oid === '';
}

/** Whether the token holds one of `allowed` (case-insensitive); an app-only token always does. */
export function hasGraphPermission(
  claims: Pick<AccessTokenClaims, 'oid' | 'scp'>,
  allowed: readonly string[],
): boolean {
  if (isAppOnly(claims)) return true;
  const granted = (claims.scp ?? '').split(' ').filter((s) => s !== '');
  const wanted = allowed.map((s) => s.toLowerCase());
  return granted.some((s) => wanted.includes(s.toLowerCase()));
}
