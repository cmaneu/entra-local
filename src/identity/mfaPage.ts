import {
  escapeHtml,
  footer,
  page,
  SIGNIN_FIELDS,
  SS_STYLE,
  securityCallout,
} from './signinPage.js';

/** Form fields of the hosted MFA challenge page (it POSTs back to `/authorize` with `__el_state`). */
export const MFA_FIELDS = {
  /** Signed MFA state (user, code hash, expiry, `amr`); its presence routes the POST to the challenge. */
  mfa: '__el_mfa',
  /** The submitted one-time code. */
  code: '__el_mfa_code',
  /** `verify` or `resend`. */
  step: '__el_mfa_step',
} as const;

export interface MfaPageOptions {
  actionPath: string;
  /** Signed authorize snapshot (`__el_state`). */
  signedState: string;
  /** Signed MFA state (`__el_mfa`). */
  mfaState: string;
  appName: string;
  continueTo: string;
  tenantId: string;
  issuer: string;
  /** The address the code was sent to. */
  address: string;
  /** The simulated code, shown in the "Simulated e-mail" panel; omitted after a wrong attempt. */
  code?: string | null;
  error?: string | null;
}

/** The MFA challenge page: asks for the one-time code sent to the user's e-mail address. */
export function renderMfaChallenge(o: MfaPageOptions): string {
  const panel = o.code
    ? `<div class="simmail" role="note">
    <p class="label">Simulated e-mail — Entra Local does not send e-mail</p>
    <div>Your verification code is <span class="code" data-testid="el-simulated-code">${escapeHtml(o.code)}</span></div>
    <p class="note">Sent to ${escapeHtml(o.address)}. It expires in 10 minutes.</p>
  </div>`
    : '';
  const error = o.error ? `<div class="err" role="alert">${escapeHtml(o.error)}</div>` : '';
  const body = `${securityCallout()}
  <h1>Verify your identity</h1>
  <p class="sub">Multifactor authentication: enter the code sent to <span class="mono" style="font-size:13px">${escapeHtml(o.address)}</span>.</p>
  ${error}
  ${panel}
  <form method="post" action="${escapeHtml(o.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(o.signedState)}" />
    <input type="hidden" name="${MFA_FIELDS.mfa}" value="${escapeHtml(o.mfaState)}" />
    <label for="el-mfa-code">Verification code</label>
    <input id="el-mfa-code" type="text" name="${MFA_FIELDS.code}" autocomplete="one-time-code"
           inputmode="numeric" maxlength="6" autofocus class="mono" />
    <button class="primary" type="submit" name="${MFA_FIELDS.step}" value="verify">Verify</button>
    <button class="secondary" type="submit" name="${MFA_FIELDS.step}" value="resend" formnovalidate
            data-testid="el-resend-code">Resend code</button>
  </form>
  ${footer(o.tenantId, o.issuer)}`;
  return page(
    'Verify your identity',
    o.appName,
    body,
    'Verify your identity — Entra Local',
    SS_STYLE,
  );
}
