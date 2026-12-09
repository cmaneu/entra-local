import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../store/store.js';
import type { SignedStateSigner } from './authState.js';
import type { MfaCodeLedger } from './mfaHosted.js';
import {
  CODE_TTL_MS,
  findEnabledUserByEmail,
  generateCode,
  isPlausibleEmail,
  normalizeEmail,
  STATE_TTL_MS,
  type SelfServiceBase,
  type SelfServiceDeps,
  type SelfServiceOutcome,
} from './selfService.js';
import {
  renderErrorPage,
  renderSelfServiceEmail,
  renderVerifyCode,
  SS_FIELDS,
} from './signinPage.js';

/**
 * Hosted "Email with one-time passcode" sign-in: a user flow whose `signInMethod` is `emailOtp`
 * replaces the password / account-picker page with e-mail -> simulated code -> signed in. The
 * code goes through the same delivery seam as sign-up (log, `/admin/api/outbox`, OnOtpSend
 * callout with `requestType: signIn`). The flow's own state travels in the signed `__el_ss`
 * field, as for the self-service flows; the e-mail always comes from that state after step one.
 */

/** Marker the form posts as `__el_flow`. */
export const EMAIL_OTP_FLOW = 'otp';

/** Signed `__el_ss` payload of the e-mail OTP sign-in. */
export interface EmailOtpState {
  flow: typeof EMAIL_OTP_FLOW;
  /** Id of the attempt: the key of its single-use code in the ledger (a resend keeps it). */
  fid: string;
  email: string;
  userId: string;
  /** Epoch ms after which the whole attempt is rejected. */
  exp: number;
  /** SHA-256 binding the code to the e-mail (not secret; the code is shown on the page). */
  codeHash: string;
  /** Epoch ms after which the code is no longer accepted. */
  codeExp: number;
}

export interface EmailOtpDeps {
  store: Store;
  signer: SignedStateSigner<EmailOtpState>;
  /** The one code each live attempt accepts; a code is consumed when it signs in. */
  codes: MfaCodeLedger;
  now: () => number;
  deliver: SelfServiceDeps['deliver'];
}

function hashOtp(email: string, code: string): string {
  return createHash('sha256').update(`otp-signin\n${email}\n${code}`, 'utf8').digest('hex');
}

function field(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return '';
}

function html(status: number, body: string): SelfServiceOutcome {
  return { kind: 'html', status, html: body };
}

function restart(base: SelfServiceBase, message: string): SelfServiceOutcome {
  return html(
    400,
    renderErrorPage({
      title: 'Invalid request',
      message,
      tenantId: base.tenantId,
      issuer: base.issuer,
    }),
  );
}

/** The first page: ask for the e-mail address (prefilled from `login_hint`). */
export function renderEmailOtpEntry(
  base: SelfServiceBase,
  hint: string,
  error?: string,
  federationHtml?: string,
): string {
  return renderSelfServiceEmail({
    ...base,
    flow: EMAIL_OTP_FLOW,
    email: hint,
    ...(federationHtml ? { federationHtml } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

async function issueCode(
  deps: EmailOtpDeps,
  base: SelfServiceBase,
  email: string,
  userId: string,
  flow: { fid: string; exp: number },
): Promise<SelfServiceOutcome> {
  const { fid, exp } = flow;
  const code = generateCode();
  const state: EmailOtpState = {
    flow: EMAIL_OTP_FLOW,
    fid,
    email,
    userId,
    exp,
    codeHash: hashOtp(email, code),
    codeExp: deps.now() + CODE_TTL_MS,
  };
  const delivery = await deps.deliver({
    requestType: 'signIn',
    channel: 'email',
    to: email,
    code,
    clientId: base.clientId,
    surface: 'hosted',
    ...(base.locale !== undefined ? { locale: base.locale } : {}),
    ...(base.clientIp !== undefined ? { clientIp: base.clientIp } : {}),
    ...(base.correlationId !== undefined ? { correlationId: base.correlationId } : {}),
  });
  if (!delivery.delivered) {
    return restart(base, 'We could not send the verification code. Please try again.');
  }
  deps.codes.remember(fid, state.codeHash, state.codeExp);
  return html(
    200,
    renderVerifyCode({
      ...base,
      flow: EMAIL_OTP_FLOW,
      ss: deps.signer.sign(state),
      email,
      code,
    }),
  );
}

/** Run one step of the e-mail OTP sign-in for the (already verified) authorize state. */
export async function runEmailOtpStep(
  deps: EmailOtpDeps,
  base: SelfServiceBase,
  body: Record<string, unknown>,
  loginHint: string,
): Promise<SelfServiceOutcome> {
  const step = field(body, SS_FIELDS.step);
  const now = deps.now();

  if (step === 'email') {
    const typed = field(body, SS_FIELDS.email);
    const email = normalizeEmail(typed);
    if (!isPlausibleEmail(email)) {
      return html(200, renderEmailOtpEntry(base, typed, 'Enter a valid email address.'));
    }
    const user = findEnabledUserByEmail(deps.store, email);
    if (!user) {
      return html(
        200,
        renderEmailOtpEntry(base, typed, "We couldn't find an account with that email address."),
      );
    }
    return issueCode(deps, base, email, user.id, { fid: randomUUID(), exp: now + STATE_TTL_MS });
  }
  if (step === '') return html(200, renderEmailOtpEntry(base, loginHint));

  const token = field(body, SS_FIELDS.ss);
  const state = token ? deps.signer.verify(token) : undefined;
  if (
    !state ||
    state.flow !== EMAIL_OTP_FLOW ||
    typeof state.exp !== 'number' ||
    typeof state.fid !== 'string'
  ) {
    return restart(base, 'The request could not be verified. Please restart sign-in.');
  }
  if (now > state.exp) return restart(base, 'This session has expired. Please restart sign-in.');

  if (step === 'resend') {
    return issueCode(deps, base, state.email, state.userId, { fid: state.fid, exp: state.exp });
  }

  if (step === 'code') {
    const page = (error: string): SelfServiceOutcome =>
      html(
        200,
        renderVerifyCode({ ...base, flow: EMAIL_OTP_FLOW, ss: token, email: state.email, error }),
      );
    if (now > state.codeExp) return page('This verification code has expired. Request a new one.');
    // A code that already signed in, or one a resend replaced, is as wrong as a mistyped one.
    if (
      hashOtp(state.email, field(body, SS_FIELDS.code).trim()) !== state.codeHash ||
      !deps.codes.accepts(state.fid, state.codeHash)
    ) {
      return page('That code is incorrect. Please try again.');
    }
    deps.codes.consume(state.fid);
    const user = deps.store.users.getById(state.userId);
    if (!user || !user.accountEnabled) {
      return restart(base, 'The account is not available. Please restart sign-in.');
    }
    return { kind: 'signedIn', user };
  }
  return restart(base, 'The request could not be verified. Please restart sign-in.');
}
