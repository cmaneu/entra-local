import { createHash, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { User } from '../store/types.js';
import { flowForApp } from './userFlows.js';
import { deliveryAddress } from './nativeAuth/common.js';

/**
 * Multifactor authentication as External ID does it: an e-mail one-time passcode as the second
 * factor after the first factor (password) succeeded. In a real external tenant MFA is enforced per
 * app through Conditional Access; here a user flow of the directory file turns it on for the apps it
 * lists (`userFlows[].mfa`). Shared by the hosted sign-in (`mfaHosted.ts`) and native authentication
 * (`nativeAuth/mfa.ts`). Nothing here is persisted: the strong method of a user is their delivery
 * address (`deliveryAddress`), the code travels in signed or sealed state.
 */

/** The second-factor methods the emulator supports (SMS is not emulated). */
export type MfaMethod = 'email';

export interface MfaPolicy {
  methods: MfaMethod[];
}

/** `amr` values of a password sign-in that completed MFA. */
export const AMR_PASSWORD_MFA: readonly string[] = ['pwd', 'mfa'];
/** `amr` of an SSO session established with a password only (not satisfying MFA). */
export const AMR_PASSWORD: readonly string[] = ['pwd'];
/** `amr` of an SSO session established by the e-mail one-time passcode sign-in. */
export const AMR_OTP: readonly string[] = ['otp'];
/** `amr` values of a sign-in with no password step (account picker) that completed MFA. */
export const AMR_MFA_ONLY: readonly string[] = ['mfa'];

/** The MFA policy of `appId`, or `undefined` when its user flow does not require MFA. */
export function mfaPolicyFor(
  config: Pick<Config, 'directory'>,
  appId: string,
): MfaPolicy | undefined {
  const mfa = flowForApp(config, appId)?.mfa;
  return mfa?.required ? { methods: mfa.methods } : undefined;
}

/** A registered strong authentication method of a user. */
export interface MfaEnrolledMethod {
  /** Stable GUID-shaped id (what `/introspect` returns and `/challenge` takes as `id`). */
  id: string;
  method: MfaMethod;
  /** Where the code goes. */
  address: string;
}

/** Deterministic GUID-shaped id of the user's e-mail method. */
export function mfaMethodId(userId: string, method: MfaMethod): string {
  const h = createHash('sha256').update(`mfa\n${method}\n${userId}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The strong methods `user` has that `policy` allows (the e-mail address on the account, if any). */
export function enrolledMfaMethods(
  store: Store,
  user: User,
  policy: MfaPolicy,
): MfaEnrolledMethod[] {
  const address = deliveryAddress(user, store.users.listIdentities(user.id));
  if (address === null || !policy.methods.includes('email')) return [];
  return [{ id: mfaMethodId(user.id, 'email'), method: 'email', address }];
}

/** SHA-256 (hex) binding an MFA code to the user it was sent for. */
export function hashMfaCode(userId: string, code: string): string {
  return createHash('sha256').update(`mfa\n${userId}\n${code}`, 'utf8').digest('hex');
}

/** Constant-time check of a submitted (trimmed) code against the recorded hash. */
export function mfaCodeMatches(userId: string, codeHash: string, submitted: string): boolean {
  const expected = Buffer.from(codeHash, 'utf8');
  const actual = Buffer.from(hashMfaCode(userId, submitted.trim()), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
