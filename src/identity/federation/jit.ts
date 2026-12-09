import { createHash } from 'node:crypto';
import type { ResolvedIdentityProvider } from '../../config/directoryFile.js';
import { resolveTenantDomain } from '../../config/directoryFile.js';
import type { Config } from '../../config/schema.js';
import { transaction } from '../../store/db.js';
import type { Store } from '../../store/store.js';
import type { User } from '../../store/types.js';
import { emailTaken, isUniqueViolation } from '../userFlows.js';

/**
 * Just-in-time provisioning for a simulated federated sign-in. The user is found by the identity
 * `{ signInType: 'federated', issuer: <idp claim value>, issuerAssignedId: <sub> }`; when absent it
 * is created from the provider profile with that identity (and no local sign-in identity, so
 * native authentication answers `redirect`). Repeat sign-ins keep the same object id.
 */

/** What the simulated provider returns about the person. */
export interface FederatedProfile {
  sub: string;
  email: string;
  name: string;
  givenName: string | null;
  surname: string | null;
}

type JitConfig = Pick<Config, 'tenantId' | 'directory'>;

export interface JitResult {
  user: User;
  created: boolean;
}

/** Deterministic subject for a typed e-mail address, so signing in again yields the same user. */
export function syntheticSub(email: string): string {
  return `sim-${createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 20)}`;
}

/** Build a profile from a typed e-mail (and optional name). */
export function profileFromInput(email: string, name: string): FederatedProfile {
  const e = email.trim().toLowerCase();
  const [first, ...rest] = name.trim().split(/\s+/).filter(Boolean);
  return {
    sub: syntheticSub(e),
    email: e,
    name: name.trim() || e,
    givenName: first ?? null,
    surname: rest.length > 0 ? rest.join(' ') : null,
  };
}

export function findOrCreateFederatedUser(
  store: Store,
  config: JitConfig,
  idp: ResolvedIdentityProvider,
  profile: FederatedProfile,
): JitResult {
  const existing = store.users.findByIdentity(idp.issuer, profile.sub);
  if (existing) return { user: existing, created: false };

  const domain = resolveTenantDomain(config.directory, config.tenantId);
  const email = profile.email.trim().toLowerCase();
  // A local account may already own the address: the federated user is a separate account (no
  // automatic linking, as in Entra) and gets a UPN derived from the provider subject.
  // The local part is a short hash of (issuer, sub): the raw values hold characters a UPN cannot
  // (`https://`, `|`) and distinct subjects could sanitise to the same text.
  const digest = createHash('sha256').update(`${idp.issuer}\u0000${profile.sub}`).digest('hex');
  const taken = emailTaken(store, email);
  // A hash prefix that is already a UPN (vanishingly unlikely) is retried with a longer one.
  for (const length of taken ? [12, 32] : [0]) {
    const upn = taken ? `sim-${digest.slice(0, length)}@${domain}` : email;
    try {
      return transaction(store.db, () => {
        const user = store.users.create({
          tenantId: config.tenantId,
          userPrincipalName: upn,
          mail: email,
          displayName: profile.name,
          givenName: profile.givenName,
          surname: profile.surname,
          accountEnabled: true,
        });
        store.users.replaceIdentities(user.id, [
          { signInType: 'federated', issuer: idp.issuer, issuerAssignedId: profile.sub },
        ]);
        return { user, created: true };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = store.users.findByIdentity(idp.issuer, profile.sub);
      if (raced) return { user: raced, created: false };
      if (!taken) throw err;
    }
  }
  throw new Error('Could not derive a unique user principal name for the federated user');
}
