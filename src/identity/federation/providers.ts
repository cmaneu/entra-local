import type { ResolvedIdentityProvider } from '../../config/directoryFile.js';
import type { Config } from '../../config/schema.js';
import { flowForApp } from '../userFlows.js';

/**
 * Simulated federated identity providers (External ID "Google, Facebook, Apple, custom OIDC"):
 * which providers an app's user flow offers and how a `domain_hint` selects one. Providers are
 * declared in the directory file (`identityProviders`); nothing here talks to a network.
 */

type DirectoryConfig = Pick<Config, 'directory'>;

/** The identity providers the user flow of `appId` offers (none when the app is in no flow). */
export function idpsForApp(config: DirectoryConfig, appId: string): ResolvedIdentityProvider[] {
  const flow = flowForApp(config, appId);
  const all = config.directory?.identityProviders ?? [];
  if (!flow) return [];
  return flow.identityProviders.flatMap((id) => all.filter((d) => d.id === id));
}

/** The provider `domain_hint` selects: matched on its `idp` claim value or its id (any case). */
export function matchDomainHint(
  idps: readonly ResolvedIdentityProvider[],
  hint: string | undefined,
): ResolvedIdentityProvider | undefined {
  if (!hint) return undefined;
  const h = hint.trim().toLowerCase();
  return idps.find((d) => d.issuer.toLowerCase() === h || d.id.toLowerCase() === h);
}

/** Path (without origin) of a provider's simulated sign-in page. */
export function simulatePath(tenant: string, idpId: string): string {
  return `/${tenant}/federation/${encodeURIComponent(idpId)}/simulate`;
}
