import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CustomAttributeValue } from '../../store/types.js';
import { createSealedStateCodec } from '../authState.js';

/**
 * Native-authentication continuation tokens: stateless, AES-GCM sealed snapshots of one sign-in,
 * sign-up or password-reset attempt (`{ flow, step, clientId, exp, … }`). Nothing is stored
 * server-side, so a token stays valid (and replayable) until it expires, which is what lets a
 * client retry the same token after a wrong password or code. A token is bound to the client it was
 * issued to, and every issued token gets a fresh lifetime. Tokens do not survive an emulator restart
 * (per-process key). The one thing kept server-side is the newest code of each flow (`flowId`,
 * `latestCode.ts`), so that a resend invalidates the earlier code. A sign-up token never carries a
 * plaintext password: only its scrypt hash.
 */

/** Lifetime of every issued continuation token. */
export const CONTINUATION_TTL_MS = 15 * 60_000;

export type NativeFlow = 'signin' | 'signup' | 'reset';

/** The values a client may list in `challenge_type`. */
export const CHALLENGE_TYPES = ['password', 'oob', 'redirect'] as const;
export type ChallengeType = (typeof CHALLENGE_TYPES)[number];

export function isChallengeType(value: unknown): value is ChallengeType {
  return (CHALLENGE_TYPES as readonly unknown[]).includes(value);
}

export const SIGN_IN_STEPS = ['initiated', 'password', 'oob', 'mfa', 'mfa_oob'] as const;
export const SIGN_UP_STEPS = [
  'started',
  'oob',
  'password_required',
  'attributes_required',
  'completed',
] as const;
export const RESET_STEPS = ['started', 'oob', 'verified', 'submitted', 'completed'] as const;

export type SignInStep = (typeof SIGN_IN_STEPS)[number];
export type SignUpStep = (typeof SIGN_UP_STEPS)[number];
export type ResetStep = (typeof RESET_STEPS)[number];

interface StateBase {
  v: 1;
  clientId: string;
  /**
   * Random id of the whole sign-in, sign-up or reset attempt, minted at its first step and carried by
   * every token of it. It keys the server-side record of the newest one-time code (`latestCode.ts`),
   * which is how a resend invalidates the code sent before it.
   */
  flowId: string;
  /** `step: 'oob'` only: {@link hashNativeCode} of the code that was sent. */
  codeHash?: string;
  /** Epoch ms after which the token is rejected. */
  exp: number;
}

export interface SignInState extends StateBase {
  flow: 'signin';
  step: SignInStep;
  userId: string;
  /** The `challenge_type` list the client sent at `/initiate`; `/challenge` falls back to it. */
  challengeTypes: ChallengeType[];
  /** The `capabilities` the client sent at `/initiate` (`mfa_required`, `registration_required`). */
  capabilities?: string[];
}

export interface SignUpState extends StateBase {
  flow: 'signup';
  step: SignUpStep;
  /** The normalised address being signed up (and where the code is sent). */
  email: string;
  /** scrypt `hashPassword` output of the chosen password; never the password itself. */
  passwordHash?: string;
  /** Attribute values collected so far, keyed by short name. */
  attributes?: Record<string, CustomAttributeValue>;
  /** `step: 'completed'` only: the created user. */
  userId?: string;
}

export interface ResetState extends StateBase {
  flow: 'reset';
  step: ResetStep;
  userId: string;
}

export type ContinuationState = SignInState | SignUpState | ResetState;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What `issue` takes: a state without the version and expiry it adds itself. */
export type NewContinuationState = DistributiveOmit<ContinuationState, 'v' | 'exp'>;

export type OpenResult =
  | { ok: true; state: ContinuationState }
  | { ok: false; reason: 'invalid' | 'expired' };

export interface ContinuationTokens {
  /** Seal `p` into a token valid for `ttlMs` (default {@link CONTINUATION_TTL_MS}). */
  issue(p: NewContinuationState, ttlMs?: number): string;
  /** Unseal `token` and check it was issued to `clientId` and is unexpired. */
  open(token: string, clientId: string): OpenResult;
}

/** Whether `state` is of `flow` and at one of `steps` (narrows to that flow's state type). */
export function inSteps<S extends ContinuationState>(
  state: ContinuationState,
  flow: S['flow'],
  steps: readonly S['step'][],
): state is S {
  return state.flow === flow && (steps as readonly string[]).includes(state.step);
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** Shape check of an unsealed snapshot: a state forged with our key is still refused when malformed. */
function isValidState(state: ContinuationState): boolean {
  if (state.v !== 1 || !isString(state.clientId) || typeof state.exp !== 'number') return false;
  if (!isString(state.flowId)) return false;
  if (state.codeHash !== undefined && !isString(state.codeHash)) return false;
  switch (state.flow) {
    case 'signin':
      return (
        (SIGN_IN_STEPS as readonly string[]).includes(state.step) &&
        isString(state.userId) &&
        Array.isArray(state.challengeTypes) &&
        (state.challengeTypes as unknown[]).every(isChallengeType) &&
        (state.capabilities === undefined ||
          (Array.isArray(state.capabilities) && (state.capabilities as unknown[]).every(isString)))
      );
    case 'reset':
      return (RESET_STEPS as readonly string[]).includes(state.step) && isString(state.userId);
    case 'signup': {
      if (!(SIGN_UP_STEPS as readonly string[]).includes(state.step) || !isString(state.email)) {
        return false;
      }
      if (state.passwordHash !== undefined && !isString(state.passwordHash)) return false;
      if (state.step === 'completed' && !isString(state.userId)) return false;
      const attrs: unknown = state.attributes;
      return (
        attrs === undefined ||
        (typeof attrs === 'object' && attrs !== null && !Array.isArray(attrs))
      );
    }
    default:
      return false;
  }
}

export function createContinuationTokens(
  opts: { key?: Buffer; now?: () => number } = {},
): ContinuationTokens {
  const now = opts.now ?? ((): number => Date.now());
  const codec = createSealedStateCodec<ContinuationState>(
    opts.key ?? randomBytes(32),
    'entra-local/native-auth/continuation/v1',
  );
  return {
    issue(p, ttlMs = CONTINUATION_TTL_MS) {
      return codec.seal({ v: 1, ...p, exp: now() + ttlMs } as ContinuationState);
    },
    open(token, clientId) {
      const state = codec.open(token);
      if (!state || !isValidState(state) || state.clientId !== clientId) {
        return { ok: false, reason: 'invalid' };
      }
      if (now() > state.exp) return { ok: false, reason: 'expired' };
      return { ok: true, state };
    },
  };
}

/**
 * SHA-256 (hex) binding a one-time code to its flow and to who it was sent to: the user id for
 * sign-in and reset, the e-mail address for sign-up (no user exists yet).
 */
export function hashNativeCode(subject: string, code: string, flow: NativeFlow = 'signin'): string {
  return createHash('sha256').update(`${flow}\n${subject}\n${code}`, 'utf8').digest('hex');
}

/** Whether `submitted` (trimmed) is the code recorded in `state`; constant-time comparison. */
export function codeMatches(state: ContinuationState, submitted: string): boolean {
  if (state.codeHash === undefined) return false;
  const subject = state.flow === 'signup' ? state.email : state.userId;
  const expected = Buffer.from(state.codeHash, 'utf8');
  const actual = Buffer.from(hashNativeCode(subject, submitted.trim(), state.flow), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
