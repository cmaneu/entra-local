import { randomUUID } from 'node:crypto';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { User } from '../store/types.js';
import type { SignedStateSigner } from './authState.js';
import type { CodeDelivery } from './codeDelivery.js';
import { enrolledMfaMethods, hashMfaCode, mfaCodeMatches, type MfaPolicy } from './mfa.js';
import { MFA_FIELDS, renderMfaChallenge } from './mfaPage.js';
import { CODE_TTL_MS, generateCode, STATE_TTL_MS } from './selfService.js';
import { renderErrorPage } from './signinPage.js';

/**
 * The hosted MFA step of `/authorize`: after the first factor, send an e-mail one-time passcode
 * (through the shared code-delivery seam: log, `/admin/api/outbox`, optional OnOtpSend callout),
 * render the challenge page and verify the code. State travels in the signed `__el_mfa` field (user,
 * code hash, expiry, `amr`); the original authorize snapshot stays in `__el_state`.
 */

export interface MfaState {
  userId: string;
  /** Identifies one challenge flow: a resend keeps it, the {@link MfaCodeLedger} tracks its code. */
  fid: string;
  /** Epoch ms after which the whole state is rejected (verify, resend and the expired-code path). */
  exp: number;
  codeHash: string;
  /** Epoch ms after which the code is rejected. */
  codeExp: number;
  /** `amr` values the tokens of this sign-in carry. */
  amr: string[];
}

/**
 * The one code each live challenge flow accepts: a resend replaces it and a verified code is
 * consumed, so neither an older code nor a replayed state + code works. In memory (lost on restart,
 * which only makes an in-flight challenge restart), fail-closed: a flow without a record accepts nothing.
 */
export interface MfaCodeLedger {
  remember(fid: string, codeHash: string, exp: number): void;
  accepts(fid: string, codeHash: string): boolean;
  consume(fid: string): void;
}

export function createMfaCodeLedger(now: () => number = Date.now): MfaCodeLedger {
  const records = new Map<string, { codeHash: string; exp: number }>();
  return {
    remember(fid, codeHash, exp) {
      records.delete(fid);
      records.set(fid, { codeHash, exp });
      for (const [id, r] of records) {
        if (r.exp >= now()) break;
        records.delete(id);
      }
    },
    accepts(fid, codeHash) {
      const r = records.get(fid);
      return r !== undefined && now() <= r.exp && r.codeHash === codeHash;
    },
    consume(fid) {
      records.delete(fid);
    },
  };
}

export interface HostedMfaDeps {
  store: Store;
  config: Config;
  signer: SignedStateSigner<MfaState>;
  codes: MfaCodeLedger;
  now: () => number;
  deliver: CodeDelivery['deliverCode'];
}

/** What the authorize handler passes in to render pages and deliver the code. */
export interface HostedMfaBase {
  actionPath: string;
  signedState: string;
  appName: string;
  continueTo: string;
  tenantId: string;
  issuer: string;
  clientId: string;
  locale: string | undefined;
  clientIp: string | undefined;
  correlationId: string | undefined;
}

export type HostedMfaOutcome =
  | { kind: 'html'; status: number; html: string }
  | { kind: 'verified'; user: User; amr: string[] };

const UNVERIFIED = 'The request could not be verified. Please restart sign-in.';

function errorPage(base: HostedMfaBase, message: string): HostedMfaOutcome {
  return {
    kind: 'html',
    status: 400,
    html: renderErrorPage({
      title: 'Multifactor authentication',
      message,
      tenantId: base.tenantId,
      issuer: base.issuer,
    }),
  };
}

/** Send a fresh code to the user's e-mail method and render the challenge page. */
async function challenge(
  deps: HostedMfaDeps,
  base: HostedMfaBase,
  user: User,
  policy: MfaPolicy,
  amr: string[],
  flow: { fid: string; exp: number },
  error: string | null,
): Promise<HostedMfaOutcome> {
  const method = enrolledMfaMethods(deps.store, user, policy)[0];
  if (!method) {
    // Registering a strong method is not emulated: nothing to send the code to.
    return errorPage(
      base,
      'Multifactor authentication is required but this account has no e-mail address to send a code to.',
    );
  }
  const code = generateCode();
  const state: MfaState = {
    userId: user.id,
    fid: flow.fid,
    exp: flow.exp,
    codeHash: hashMfaCode(user.id, code),
    codeExp: deps.now() + CODE_TTL_MS,
    amr,
  };
  const delivery = await deps.deliver({
    requestType: 'signIn',
    channel: 'email',
    to: method.address,
    code,
    clientId: base.clientId,
    surface: 'hosted',
    ...(base.locale !== undefined ? { locale: base.locale } : {}),
    ...(base.clientIp !== undefined ? { clientIp: base.clientIp } : {}),
    ...(base.correlationId !== undefined ? { correlationId: base.correlationId } : {}),
  });
  if (!delivery.delivered) {
    return errorPage(base, 'We could not send the verification code. Please try again.');
  }
  deps.codes.remember(state.fid, state.codeHash, flow.exp);
  return {
    kind: 'html',
    status: 200,
    html: renderMfaChallenge({
      ...base,
      mfaState: deps.signer.sign(state),
      address: method.address,
      code,
      error,
    }),
  };
}

/** Start the challenge for `user`, who passed the first factor. */
export function startHostedMfa(
  deps: HostedMfaDeps,
  base: HostedMfaBase,
  user: User,
  policy: MfaPolicy,
  amr: string[],
): Promise<HostedMfaOutcome> {
  return challenge(
    deps,
    base,
    user,
    policy,
    amr,
    { fid: randomUUID(), exp: deps.now() + STATE_TTL_MS },
    null,
  );
}

/** Handle a POST of the challenge page: verify the code or resend it. */
export async function runHostedMfaStep(
  deps: HostedMfaDeps,
  base: HostedMfaBase,
  policy: MfaPolicy,
  body: Record<string, unknown>,
): Promise<HostedMfaOutcome> {
  const signed = body[MFA_FIELDS.mfa];
  const state = typeof signed === 'string' ? deps.signer.verify(signed) : undefined;
  const user = state ? deps.store.users.getById(state.userId) : undefined;
  if (!state || !user || !user.accountEnabled) return errorPage(base, UNVERIFIED);
  if (typeof state.exp !== 'number' || deps.now() > state.exp) {
    return errorPage(base, 'This session has expired. Please restart sign-in.');
  }
  const flow = { fid: state.fid, exp: state.exp };

  if (body[MFA_FIELDS.step] === 'resend') {
    return challenge(deps, base, user, policy, state.amr, flow, null);
  }
  const rawCode = body[MFA_FIELDS.code];
  const submitted = typeof rawCode === 'string' ? rawCode : '';
  if (deps.now() > state.codeExp) {
    return challenge(
      deps,
      base,
      user,
      policy,
      state.amr,
      flow,
      'That code has expired. We sent a new one.',
    );
  }
  if (
    !mfaCodeMatches(user.id, state.codeHash, submitted) ||
    !deps.codes.accepts(state.fid, state.codeHash)
  ) {
    const method = enrolledMfaMethods(deps.store, user, policy)[0];
    return {
      kind: 'html',
      status: 200,
      html: renderMfaChallenge({
        ...base,
        mfaState: signed as string,
        address: method?.address ?? '',
        error: 'That code is incorrect. Please try again.',
      }),
    };
  }
  deps.codes.consume(state.fid);
  return { kind: 'verified', user, amr: state.amr };
}
