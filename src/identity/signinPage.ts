import type { User } from '../store/types.js';

/**
 * Server-rendered sign-in / account-picker page (feature #6) — the first user-facing UI.
 *
 * Faithfully mirrors `brand/demo.html` and the DESIGN.md tokens (Azure-blue primary, Fluent gray
 * neutrals, system-ui/Selawik UI font + Cascadia Mono for identifiers, 4px/8px radii, the
 * dark-ink-on-amber LOCAL EMULATOR badge). No framework, no external assets: a single inline-styled
 * document so it works standalone over the emulator origin. The portal SPA (#12) is separate.
 *
 * The functional contract asserted by tests is independent of styling: the account-picker lists the
 * enabled seeded users and submits `__el_user`; the password form submits `__el_username` +
 * `__el_password`; both carry the signed `__el_state` that resumes the authorize request.
 */

/** Hidden form field names that drive the interactive sign-in POST back to `/authorize`. */
export const SIGNIN_FIELDS = {
  /** Signed, integrity-protected snapshot of the original authorize params. */
  state: '__el_state',
  /** Account-picker: the selected user's object id. */
  user: '__el_user',
  /** Account-picker (many-users mode): the typed account email / UPN. */
  email: '__el_email',
  /** Password mode: the typed user principal name. */
  username: '__el_username',
  /** Password mode: the typed password. */
  password: '__el_password',
} as const;

/**
 * Hidden/visible form field names for the self-service flows (sign-up): every step POSTs back
 * to `/authorize` carrying the original signed `__el_state` plus the flow marker.
 */
export const SS_FIELDS = {
  /** Flow marker (a self-service flow name); its presence routes the POST to the state machine. */
  flow: '__el_flow',
  /** Second signed state: flow, e-mail, expiry, code hash (not secret) and the step marker. */
  ss: '__el_ss',
  /** Which self-service step is being submitted (e.g. `email`, `code`, `resend`, `signin`). */
  step: '__el_ss_step',
  /** E-mail address typed on the first step (also the prefill hint carried by the entry links). */
  email: '__el_ss_email',
  /** The 6-digit verification code. */
  code: '__el_code',
  given: '__el_given',
  surname: '__el_surname',
  displayName: '__el_displayname',
  password: '__el_newpassword',
  confirm: '__el_confirm',
  /** Prefix of the form field of a user-flow custom attribute (`__el_attr_<Name>`). */
  attrPrefix: '__el_attr_',
} as const;

/** Above this many enabled users, the picker collapses to recently-used accounts + an email box. */
export const MANY_USERS_THRESHOLD = 3;

/** Escape a string for safe interpolation into HTML text / double-quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Initials (1–2 chars) derived from a display name, for the account avatar. */
function initials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

/** Deterministic avatar background from the DESIGN palette, keyed by user id. */
const AVATAR_COLORS = ['#0078D4', '#038387', '#8A8886', '#005A9E', '#015A5D'] as const;
function avatarColor(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

/**
 * Repeating 45°-angled "not secure" watermark, authored as a self-contained SVG tile (no external
 * assets) and URL-encoded into a CSS `data:` background. Tiled across the page background behind the
 * sign-in card so the sandbox nature is unmistakable in every screenshot.
 */
const WATERMARK_MESSAGE = 'NOT SECURE · TEST ONLY · DO NOT ENTER REAL PASSWORDS';
const WATERMARK_TILE =
  `<svg xmlns="http://www.w3.org/2000/svg" width="620" height="420" viewBox="0 0 620 420">` +
  `<g fill="#FFFFFF" fill-opacity="0.14" font-family="Segoe UI, Selawik, system-ui, sans-serif" ` +
  `font-size="22" font-weight="700" letter-spacing="2">` +
  `<text x="-40" y="120" transform="rotate(-45 310 110)">${WATERMARK_MESSAGE}</text>` +
  `<text x="-40" y="260" transform="rotate(-45 310 250)">${WATERMARK_MESSAGE}</text>` +
  `<text x="-40" y="400" transform="rotate(-45 310 390)">${WATERMARK_MESSAGE}</text>` +
  `</g></svg>`;
const WATERMARK_URI = `data:image/svg+xml,${encodeURIComponent(WATERMARK_TILE)}`;

const SHARED_STYLE = `
  :root{
    --primary-30:#004578;--primary-40:#005A9E;--primary-50:#106EBE;--primary-60:#0078D4;
    --primary-90:#DEECF9;
    --accent-40:#015A5D;--accent-60:#038387;--caution-50:#F59E0B;--caution-80:#92400E;
    --caution-90:#FEF3C7;
    --neutral-10:#201F1E;--neutral-20:#323130;--neutral-40:#605E5C;--neutral-60:#8A8886;
    --neutral-80:#E1DFDD;--neutral-85:#EDEBE9;--neutral-95:#FAF9F8;--neutral-100:#FFFFFF;
    --error-60:#D13438;--error-80:#A4262C;--error-90:#FDE7E9;
    --surface:#FFFFFF;--surface-alt:#FAF9F8;--on-surface:#201F1E;
    --font-ui:"Segoe UI","Selawik",system-ui,-apple-system,sans-serif;
    --font-mono:"Cascadia Mono","Cascadia Code",ui-monospace,Consolas,monospace;
    --r-md:4px;--r-lg:8px;
    --depth-8:0 1.6px 3.6px rgba(0,0,0,.13),0 0.3px 0.9px rgba(0,0,0,.11);
    --depth-16:0 6.4px 14.4px rgba(0,0,0,.18),0 1.2px 3.6px rgba(0,0,0,.11);
  }
  *{box-sizing:border-box;}
  body{font-family:var(--font-ui);color:var(--on-surface);
       min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;margin:0;
       background-color:var(--primary-60);
       background-image:
         url("${WATERMARK_URI}"),
         radial-gradient(at 14% 18%, var(--primary-50) 0px, transparent 50%),
         radial-gradient(at 84% 12%, var(--accent-60) 0px, transparent 48%),
         radial-gradient(at 78% 82%, var(--primary-40) 0px, transparent 52%),
         radial-gradient(at 18% 86%, var(--accent-40) 0px, transparent 48%),
         radial-gradient(at 50% 50%, var(--primary-30) 0px, transparent 60%);
       background-repeat:repeat,no-repeat,no-repeat,no-repeat,no-repeat,no-repeat;
       background-attachment:fixed;}
  .mono{font-family:var(--font-mono);}
  .card{background:var(--surface);width:440px;max-width:100%;border-radius:var(--r-lg);
        box-shadow:var(--depth-16);padding:44px;position:relative;z-index:1;}
  .head{display:flex;align-items:center;justify-content:space-between;margin-bottom:24px;}
  .app{display:flex;align-items:center;gap:8px;}
  .applogo{width:28px;height:28px;border-radius:var(--r-md);background:var(--primary-60);color:#fff;
           display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;}
  .appname{font-weight:600;font-size:15px;}
  .badge{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;
         background:var(--caution-50);color:var(--neutral-10);border-radius:var(--r-md);
         padding:3px 8px;display:inline-flex;gap:5px;align-items:center;}
  .callout{display:flex;gap:10px;align-items:flex-start;background:var(--caution-90);
           border:1px solid var(--caution-50);border-radius:var(--r-md);
           padding:12px 14px;margin:0 0 20px;}
  .callout .ico{flex:none;font-size:16px;line-height:1.3;}
  .callout p{margin:0;font-size:12.5px;line-height:1.45;color:var(--caution-80);}
  .callout strong{color:var(--caution-80);}
  h1{font-size:28px;font-weight:600;letter-spacing:-.01em;margin:0 0 4px;}
  .sub{font-size:14px;margin:0 0 20px;color:var(--neutral-40);}
  .acct{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:10px 8px;
        border:none;background:transparent;border-radius:var(--r-md);cursor:pointer;font-family:inherit;}
  .acct:hover{background:var(--neutral-95);} .acct:active{background:var(--neutral-85);}
  .acct:focus-visible{outline:2px solid var(--primary-60);outline-offset:1px;}
  .avatar{width:32px;height:32px;border-radius:9999px;display:flex;align-items:center;
          justify-content:center;color:#fff;font-size:13px;font-weight:600;flex:none;}
  .name{font-size:14px;font-weight:600;color:var(--neutral-10);display:block;}
  .upn{font-size:12px;color:var(--neutral-40);}
  .pickhint{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;
            color:var(--neutral-60);margin:0 0 6px;}
  .otheracct{margin-top:8px;}
  label{display:block;font-size:14px;font-weight:600;color:var(--neutral-20);margin:0 0 6px;}
  input[type=text],input[type=email],input[type=password]{width:100%;height:36px;padding:0 10px;
        font-size:14px;font-family:inherit;border:1px solid var(--neutral-60);border-radius:var(--r-md);
        background:var(--surface);margin-bottom:16px;}
  input:focus{outline:2px solid var(--primary-60);outline-offset:0;border-color:var(--primary-60);}
  button.primary{height:32px;padding:0 20px;border:none;border-radius:var(--r-md);
        background:var(--primary-60);color:#fff;font-size:14px;font-weight:600;font-family:inherit;
        cursor:pointer;}
  button.primary:hover{background:var(--primary-50);}
  button.primary:active{background:var(--primary-40);}
  button.primary:focus-visible{outline:2px solid var(--neutral-10);outline-offset:2px;}
  .err{background:var(--error-90);color:var(--error-80);border-radius:var(--r-md);
       padding:12px 16px;font-size:14px;margin:0 0 16px;}
  .foot{margin-top:24px;padding-top:16px;border-top:1px solid var(--neutral-85);}
  .foot p{font-size:12px;color:var(--neutral-40);margin:0;}
  .foot .warn{color:var(--caution-80);font-weight:600;}
  .foot .meta{font-size:11px;color:var(--neutral-60);margin-top:8px;}
  .divider{height:1px;background:var(--neutral-85);margin:6px 0;}
`;

/**
 * Persistent security callout shown above every "Sign in" heading: tells end users this is a test
 * authentication system and that they must never enter a real password or secret.
 */
export function securityCallout(): string {
  return `<div class="callout" role="note">
    <span class="ico" aria-hidden="true">⚠️</span>
    <p><strong>This is a test authentication system.</strong> Accounts here are fake and traffic is
       not secure. Never enter a real password, secret, or any credential you use anywhere else.</p>
  </div>`;
}

/** Common page shell (doctype, head, badge header). */
export function page(
  title: string,
  appName: string,
  body: string,
  ariaLabel = 'Sign in to Entra Local',
  extraStyle = '',
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} — Entra Local</title>
<style>${SHARED_STYLE}${extraStyle}</style>
</head>
<body>
<main class="card" role="dialog" aria-label="${escapeHtml(ariaLabel)}">
  <div class="head">
    <div class="app">
      <div class="applogo" aria-hidden="true">${escapeHtml(initials(appName))}</div>
      <span class="appname">${escapeHtml(appName)}</span>
    </div>
    <span class="badge" title="This is a local emulator, not Microsoft Entra ID">▲ Local Emulator</span>
  </div>
  ${body}
</main>
</body>
</html>`;
}

/** Standard footer disclaimer shared by every sign-in variant. */
export function footer(tenantId: string, issuer: string): string {
  return `<div class="foot">
    <p><span class="warn">Not for production use.</span>
       Entra Local is a local emulator of Microsoft Entra ID for development and testing.
       Accounts and tokens here are fake. It is not Microsoft and not affiliated with Microsoft.</p>
    <p class="meta mono">tenant ${escapeHtml(tenantId)} · issuer ${escapeHtml(issuer)}</p>
  </div>`;
}

export interface SignInPageOptions {
  /** The form POST target (`/{tenant}/oauth2/v2.0/authorize`). */
  actionPath: string;
  /** Signed, integrity-protected authorize-params snapshot. */
  signedState: string;
  /** The calling app's display name (header + "continue to"). */
  appName: string;
  /** Where the user is signing in to continue (redirect_uri), shown mono. */
  continueTo: string;
  tenantId: string;
  issuer: string;
  /** Extra escaped hidden inputs to inject into the form (e.g. the device flow's `__el_step`). */
  extraHiddenFields?: Record<string, string>;
  /** Show "No account? Create one" (self-service sign-up enabled). Off by default: HTML unchanged. */
  selfServiceSignUp?: boolean;
  /** Show "Forgot password?" on the password form (needs `REQUIRE_PASSWORD` + `PASSWORD_RESET`). */
  passwordReset?: boolean;
  /** Pre-rendered "Continue with <provider>" block (federation); empty/omitted: HTML unchanged. */
  federationHtml?: string;
}

/** Render a record of extra hidden inputs as escaped `<input type="hidden">`s. */
function renderHiddenFields(fields?: Record<string, string>): string {
  if (!fields) return '';
  return Object.entries(fields)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`,
    )
    .join('\n    ');
}

export interface AccountPickerOptions extends SignInPageOptions {
  /** Enabled users to list. */
  users: readonly User[];
  /** UPNs previously used to sign in on this device (most-recent first); drives the many-users view. */
  recentUpns?: readonly string[];
  /** Optional login_hint UPN to visually pre-select. */
  loginHint?: string | null;
  /** Optional error banner (e.g. disabled/unknown account). */
  error?: string | null;
}

/** Render a single account as a picker submit button (posts `__el_user`). */
function accountButton(u: User, loginHint?: string | null): string {
  const selected = loginHint && u.userPrincipalName === loginHint;
  return `<button class="acct" type="submit" name="${SIGNIN_FIELDS.user}" value="${escapeHtml(u.id)}"${
    selected ? ' autofocus aria-current="true"' : ''
  }>
        <span class="avatar" style="background:${avatarColor(u.id)}" aria-hidden="true">${escapeHtml(initials(u.displayName))}</span>
        <span><span class="name">${escapeHtml(u.displayName)}</span><span class="upn">${escapeHtml(u.userPrincipalName)}</span></span>
      </button>`;
}

/** Render the passwordless account-picker page (default sign-in UX). */
export function renderAccountPicker(options: AccountPickerOptions): string {
  const manyUsers = options.users.length > MANY_USERS_THRESHOLD;

  let inner: string;
  if (manyUsers) {
    // Too many accounts to list them all: show only the ones already used on this device, plus a
    // free-text email box to sign in as any account (mirrors the real Entra "use another account").
    const recent = new Set((options.recentUpns ?? []).map((u) => u.toLowerCase()));
    const recentUsers = options.users.filter((u) => recent.has(u.userPrincipalName.toLowerCase()));
    const recentList =
      recentUsers.length > 0
        ? `<p class="pickhint">Recently used</p>
      <div role="list" aria-label="Recently used accounts">
        ${recentUsers.map((u) => accountButton(u, options.loginHint)).join('\n')}
      </div>
      <div class="divider"></div>`
        : '';
    inner = `${recentList}
    <div class="otheracct">
      <label for="el-email">${recentUsers.length > 0 ? 'Use another account' : 'Email'}</label>
      <input id="el-email" type="email" name="${SIGNIN_FIELDS.email}" autocomplete="username"
             inputmode="email" placeholder="user@entralocal.dev"
             value="${escapeHtml(options.loginHint ?? '')}"${recentUsers.length === 0 ? ' autofocus' : ''} />
      <button class="primary" type="submit">Sign in</button>
    </div>`;
  } else {
    inner = `<div role="list" aria-label="Pick an account">
      ${options.users.map((u) => accountButton(u, options.loginHint)).join('\n')}
    </div>`;
  }

  const body = `${securityCallout()}
  <h1>Sign in</h1>
  <p class="sub">to continue to <span class="mono" style="font-size:13px">${escapeHtml(options.continueTo)}</span></p>
  ${options.error ? `<div class="err" role="alert">${escapeHtml(options.error)}</div>` : ''}
  <form method="post" action="${escapeHtml(options.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(options.signedState)}" />
    ${renderHiddenFields(options.extraHiddenFields)}
    ${inner}
  </form>${options.federationHtml ?? ''}${signUpLink(options, options.loginHint ?? '')}
  ${footer(options.tenantId, options.issuer)}`;

  return page(
    'Sign in',
    options.appName,
    body,
    undefined,
    options.selfServiceSignUp ? SS_STYLE : '',
  );
}

export interface PasswordFormOptions extends SignInPageOptions {
  /** Pre-filled username (login_hint or the previously typed value). */
  username?: string | null;
  /** Optional error banner (wrong credentials). */
  error?: string | null;
}

/** Render the username + password sign-in form (`REQUIRE_PASSWORD=true`). */
export function renderPasswordForm(options: PasswordFormOptions): string {
  const body = `${securityCallout()}
  <h1>Sign in</h1>
  <p class="sub">to continue to <span class="mono" style="font-size:13px">${escapeHtml(options.continueTo)}</span></p>
  ${options.error ? `<div class="err" role="alert">${escapeHtml(options.error)}</div>` : ''}
  <form method="post" action="${escapeHtml(options.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(options.signedState)}" />
    ${renderHiddenFields(options.extraHiddenFields)}
    <label for="el-username">Username</label>
    <input id="el-username" type="text" name="${SIGNIN_FIELDS.username}" autocomplete="username"
           autofocus value="${escapeHtml(options.username ?? '')}" placeholder="user@entralocal.dev" />
    <label for="el-password">Password</label>
    <input id="el-password" type="password" name="${SIGNIN_FIELDS.password}"
           autocomplete="current-password" />
    <button class="primary" type="submit">Sign in</button>${forgotPasswordLink(options)}
  </form>${options.federationHtml ?? ''}${signUpLink(options, options.username ?? '')}
  ${footer(options.tenantId, options.issuer)}`;

  return page(
    'Sign in',
    options.appName,
    body,
    undefined,
    options.selfServiceSignUp || options.passwordReset ? SS_STYLE : '',
  );
}

/** Extra styles for the self-service links and pages; only emitted when the feature is on. */
export const SS_STYLE = `
  .linkbtn{background:none;border:none;padding:0;margin:0;font:inherit;font-size:14px;
        color:var(--primary-50);cursor:pointer;text-decoration:underline;}
  .linkbtn:hover{color:var(--primary-40);}
  .linkbtn:focus-visible{outline:2px solid var(--primary-60);outline-offset:2px;}
  .altform{margin:16px 0 0;font-size:14px;color:var(--neutral-40);}
  .altform p{margin:0;}
  button.secondary{height:32px;padding:0 20px;border:1px solid var(--neutral-80);
        border-radius:var(--r-md);background:var(--surface);color:var(--neutral-20);font-size:14px;
        font-weight:600;font-family:inherit;cursor:pointer;margin-left:8px;}
  button.secondary:hover{background:var(--neutral-95);}
  .simmail{border:1px dashed var(--caution-50);background:var(--caution-90);
        border-radius:var(--r-md);padding:12px 14px;margin:0 0 16px;}
  .simmail .label{margin:0 0 6px;font-size:11px;font-weight:600;letter-spacing:.04em;
        text-transform:uppercase;color:var(--caution-80);}
  .simmail .code{font-family:var(--font-mono);font-size:24px;font-weight:700;letter-spacing:.2em;
        color:var(--neutral-10);}
  .simmail .note{margin:6px 0 0;font-size:12px;color:var(--caution-80);}
  .readonly{font-size:14px;margin:0 0 16px;color:var(--neutral-20);}
  input[type=number]{width:100%;height:36px;padding:0 10px;font-size:14px;font-family:inherit;
        border:1px solid var(--neutral-60);border-radius:var(--r-md);background:var(--surface);
        margin-bottom:16px;}
  .checkrow{display:flex;align-items:flex-start;gap:8px;margin:0 0 16px;}
  .checkrow input{margin:3px 0 0;flex:none;}
  .checkrow label{margin:0;font-weight:400;}
  .req{color:var(--error-80);}
`;

/**
 * "Forgot password?": a second submit button inside the password form, so the typed username comes
 * along as the reset flow's e-mail hint.
 */
function forgotPasswordLink(options: SignInPageOptions): string {
  if (!options.passwordReset) return '';
  return `
    <p class="altform"><button class="linkbtn" type="submit" name="${SS_FIELDS.flow}" value="reset"
       formnovalidate data-testid="el-forgot-password">Forgot password?</button></p>`;
}

/** "No account? Create one": a small POST form resuming the same signed authorize state. */
function signUpLink(
  options: Pick<SignInPageOptions, 'selfServiceSignUp' | 'actionPath' | 'signedState'>,
  emailHint: string,
): string {
  if (!options.selfServiceSignUp) return '';
  return `
  <form class="altform" method="post" action="${escapeHtml(options.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(options.signedState)}" />
    <input type="hidden" name="${SS_FIELDS.flow}" value="signup" />
    <input type="hidden" name="${SS_FIELDS.email}" value="${escapeHtml(emailHint)}" />
    <p>No account? <button class="linkbtn" type="submit" data-testid="el-create-account">Create one</button></p>
  </form>`;
}

export interface SelfServicePageOptions {
  /** The form POST target (`/{tenant}/oauth2/v2.0/authorize`). */
  actionPath: string;
  /** Signed original authorize snapshot (`__el_state`). */
  signedState: string;
  /** Second signed state (`__el_ss`) once the flow has one. */
  ss?: string | undefined;
  appName: string;
  continueTo: string;
  tenantId: string;
  issuer: string;
  /** Optional error banner. */
  error?: string | null;
  /** Which self-service flow the page belongs to. */
  flow: 'signup' | 'reset' | 'otp';
  /** Pre-rendered federation buttons, shown on the email-OTP entry page only. */
  federationHtml?: string;
  /** Offer "No account? Create one" on the email-OTP entry page. */
  selfServiceSignUp?: boolean | undefined;
}

/** Opening `<form>` + the hidden fields every self-service step carries. */
function ssFormOpen(o: SelfServicePageOptions, step?: string): string {
  return `<form method="post" action="${escapeHtml(o.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(o.signedState)}" />
    <input type="hidden" name="${SS_FIELDS.flow}" value="${o.flow}" />
    ${o.ss ? `<input type="hidden" name="${SS_FIELDS.ss}" value="${escapeHtml(o.ss)}" />` : ''}
    ${step ? `<input type="hidden" name="${SS_FIELDS.step}" value="${escapeHtml(step)}" />` : ''}`;
}

function ssError(o: SelfServicePageOptions): string {
  return o.error ? `<div class="err" role="alert">${escapeHtml(o.error)}</div>` : '';
}

function ssSub(o: SelfServicePageOptions): string {
  return `<p class="sub">to continue to <span class="mono" style="font-size:13px">${escapeHtml(o.continueTo)}</span></p>`;
}

function ssPage(o: SelfServicePageOptions, heading: string, inner: string): string {
  const body = `${securityCallout()}
  <h1>${escapeHtml(heading)}</h1>
  ${inner}
  ${footer(o.tenantId, o.issuer)}`;
  return page(heading, o.appName, body, `${heading} — Entra Local`, SS_STYLE);
}

/** Step 1 (both flows): ask for the e-mail address (prefilled from login_hint / typed username). */
export function renderSelfServiceEmail(o: SelfServicePageOptions & { email: string }): string {
  const reset = o.flow === 'reset';
  const otp = o.flow === 'otp';
  return ssPage(
    o,
    reset ? 'Reset password' : otp ? 'Sign in' : 'Create account',
    `${ssSub(o)}
  ${ssError(o)}
  ${ssFormOpen(o, 'email')}
    <label for="el-ss-email">Email</label>
    <input id="el-ss-email" type="email" name="${SS_FIELDS.email}" autocomplete="username"
           inputmode="email" autofocus placeholder="user@entralocal.dev"
           value="${escapeHtml(o.email)}" />
    <button class="primary" type="submit">Next</button>
  </form>
  ${
    otp
      ? `${o.federationHtml ?? ''}${signUpLink({ ...o, selfServiceSignUp: o.selfServiceSignUp === true }, o.email)}`
      : `${ssFormOpen(o, 'signin')}
    <input type="hidden" name="${SS_FIELDS.email}" value="${escapeHtml(o.email)}" />
    <p class="altform">${reset ? 'Remembered it?' : 'Already have an account?'}
       <button class="linkbtn" type="submit">Sign in</button></p>
  </form>`
  }`,
  );
}

export interface NewPasswordOptions extends SelfServicePageOptions {
  email: string;
}

/** Password-reset final step: choose a new password (+ confirmation) for the verified account. */
export function renderNewPassword(o: NewPasswordOptions): string {
  return ssPage(
    o,
    'Reset password',
    `${ssSub(o)}
  ${ssError(o)}
  <p class="readonly">Email verified: <span class="mono">${escapeHtml(o.email)}</span></p>
  ${ssFormOpen(o, 'password')}
    <label for="el-newpassword">New password</label>
    <input id="el-newpassword" type="password" name="${SS_FIELDS.password}" autocomplete="new-password" autofocus />
    <label for="el-confirm">Confirm new password</label>
    <input id="el-confirm" type="password" name="${SS_FIELDS.confirm}" autocomplete="new-password" />
    <button class="primary" type="submit">Reset password</button>
  </form>`,
  );
}

/** Duplicate e-mail: explain and offer to go back to sign-in with the e-mail as the hint. */
export function renderSignUpExists(o: SelfServicePageOptions & { email: string }): string {
  return ssPage(
    o,
    'Create account',
    `${ssSub(o)}
  <div class="err" role="alert">An account with this email address already exists.</div>
  <p class="readonly mono">${escapeHtml(o.email)}</p>
  ${ssFormOpen(o, 'signin')}
    <input type="hidden" name="${SS_FIELDS.email}" value="${escapeHtml(o.email)}" />
    <button class="primary" type="submit" data-testid="el-sign-in-instead">Sign in instead</button>
  </form>`,
  );
}

/**
 * Verification-code page. `code` is shown in a clearly labelled "Simulated e-mail" panel (the
 * emulator never sends e-mail); it is omitted when re-rendering after a wrong code, because the
 * signed state only carries the code's hash.
 */
export function renderVerifyCode(
  o: SelfServicePageOptions & { email: string; code?: string | null },
): string {
  const panel = o.code
    ? `<div class="simmail" role="note">
    <p class="label">Simulated e-mail — Entra Local does not send e-mail</p>
    <div>Your verification code is <span class="code" data-testid="el-simulated-code">${escapeHtml(o.code)}</span></div>
    <p class="note">Sent to ${escapeHtml(o.email)}. It expires in 10 minutes.</p>
  </div>`
    : '';
  return ssPage(
    o,
    'Verify your email',
    `<p class="sub">Enter the 6-digit code for <span class="mono" style="font-size:13px">${escapeHtml(o.email)}</span>.</p>
  ${ssError(o)}
  ${panel}
  ${ssFormOpen(o)}
    <label for="el-code">Verification code</label>
    <input id="el-code" type="text" name="${SS_FIELDS.code}" autocomplete="one-time-code"
           inputmode="numeric" maxlength="6" autofocus class="mono" />
    <button class="primary" type="submit" name="${SS_FIELDS.step}" value="code">Verify</button>
    <button class="secondary" type="submit" name="${SS_FIELDS.step}" value="resend" formnovalidate
            data-testid="el-resend-code">Resend code</button>
  </form>`,
  );
}

/** One input of the sign-up profile step (a built-in attribute or a user-flow attribute). */
export interface ProfileField {
  /** Form field name. */
  inputName: string;
  label: string;
  /** `text` for strings, `checkbox` for booleans, `number` for `int64`. */
  kind: 'text' | 'checkbox' | 'number';
  required: boolean;
  /** Echoed value of a `text` / `number` input. */
  value: string;
  /** Checked state of a `checkbox`. */
  checked?: boolean;
  autocomplete?: string;
  placeholder?: string;
  /** Error shown under the input (an OnAttributeCollectionSubmit validation error). */
  error?: string;
}

export interface SignUpProfileOptions extends SelfServicePageOptions {
  email: string;
  /** The profile inputs, in display order. */
  fields: ProfileField[];
  /** Collect a password + confirmation (`REQUIRE_PASSWORD=true`). */
  askPassword: boolean;
}

function renderProfileField(f: ProfileField, index: number): string {
  const id = `el-f-${index}`;
  const star = f.required ? ' <span class="req" aria-hidden="true">*</span>' : '';
  const req = f.required ? ' required' : '';
  const fieldError = f.error
    ? `<div class="err" role="alert" data-testid="el-field-error" data-field="${escapeHtml(f.inputName)}">${escapeHtml(f.error)}</div>`
    : '';
  if (f.kind === 'checkbox') {
    return `<div class="checkrow">
    <input id="${id}" type="checkbox" name="${escapeHtml(f.inputName)}" value="true"${f.checked ? ' checked' : ''}${req} />
    <label for="${id}">${escapeHtml(f.label)}${star}</label>
    </div>${fieldError}`;
  }
  const attrs = [
    f.kind === 'number' ? 'type="number" step="1"' : 'type="text"',
    `name="${escapeHtml(f.inputName)}"`,
    f.autocomplete ? `autocomplete="${escapeHtml(f.autocomplete)}"` : '',
    f.placeholder ? `placeholder="${escapeHtml(f.placeholder)}"` : '',
    index === 0 ? 'autofocus' : '',
    req.trim(),
  ].filter(Boolean);
  return `<label for="${id}">${escapeHtml(f.label)}${star}</label>
    <input id="${id}" ${attrs.join(' ')} value="${escapeHtml(f.value)}" />${fieldError}`;
}

/** Sign-up final step: profile (and password in password mode) for the verified e-mail. */
export function renderSignUpProfile(o: SignUpProfileOptions): string {
  const pw = o.askPassword
    ? `<label for="el-newpassword">Password</label>
    <input id="el-newpassword" type="password" name="${SS_FIELDS.password}" autocomplete="new-password" />
    <label for="el-confirm">Confirm password</label>
    <input id="el-confirm" type="password" name="${SS_FIELDS.confirm}" autocomplete="new-password" />`
    : '';
  return ssPage(
    o,
    'Create account',
    `${ssSub(o)}
  ${ssError(o)}
  <p class="readonly">Email verified: <span class="mono">${escapeHtml(o.email)}</span></p>
  ${ssFormOpen(o, 'profile')}
    ${o.fields.map(renderProfileField).join('')}
    ${pw}
    <button class="primary" type="submit">Create account</button>
  </form>`,
  );
}

export interface ErrorPageOptions {
  title: string;
  message: string;
  tenantId: string;
  issuer: string;
}

/**
 * Render a non-redirecting error page (HTTP 400) for invalid `client_id`/`redirect_uri` — these
 * must NEVER redirect to an unvalidated URI (open-redirect protection).
 */
export function renderErrorPage(options: ErrorPageOptions): string {
  const body = `<h1>${escapeHtml(options.title)}</h1>
  <p class="sub">Entra Local could not process this sign-in request.</p>
  <div class="err" role="alert">${escapeHtml(options.message)}</div>
  ${footer(options.tenantId, options.issuer)}`;
  return page('Sign-in error', 'Entra Local', body);
}

export interface SignedOutPageOptions {
  tenantId: string;
  issuer: string;
  returnToApplicationUrl?: string;
}

/**
 * Render the minimal, accessible "signed out" confirmation page (feature #9 logout). Functional and
 * lightly styled from the shared DESIGN tokens; the full branded treatment is deferred to #12.
 */
export function renderSignedOutPage(options: SignedOutPageOptions): string {
  let safeReturnToApplicationUrl: string | undefined;
  if (options.returnToApplicationUrl) {
    try {
      const parsed = new URL(options.returnToApplicationUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        safeReturnToApplicationUrl = parsed.toString();
      }
    } catch {
      safeReturnToApplicationUrl = undefined;
    }
  }
  const returnToApplication = safeReturnToApplicationUrl
    ? `<p><a class="primary" href="${escapeHtml(safeReturnToApplicationUrl)}">Return to application</a></p>`
    : '';
  const body = `<h1>You're signed out</h1>
  <p class="sub">Your Entra Local session has ended. You can close this window.</p>
  ${returnToApplication}
  ${footer(options.tenantId, options.issuer)}`;
  return page('Signed out', 'Entra Local', body, 'Signed out of Entra Local');
}

/** Hidden field names driving the device-approval (#15) `/devicecode/verify` POST state machine. */
export const DEVICE_FIELDS = {
  /** `lookup` | `signin` | `decide` — selects the `/verify` branch. */
  step: '__el_step',
  /** The human user code (code-entry input + carried hidden). */
  userCode: 'user_code',
  /** `approve` | `deny` (decide step). */
  decision: '__el_decision',
} as const;

export interface DeviceCodeEntryOptions {
  /** Form POST target (`/{tenant}/oauth2/v2.0/devicecode/verify`). */
  actionPath: string;
  /** Optional pre-fill from `?user_code=` on the GET. */
  userCode?: string | null;
  /** Optional error banner (e.g. a previous not-found). */
  error?: string | null;
  tenantId: string;
  issuer: string;
}

/** Render the device-code entry page (`GET /devicecode`): type/confirm the `user_code`. */
export function renderDeviceCodeEntry(options: DeviceCodeEntryOptions): string {
  const body = `${securityCallout()}
  <h1>Enter code</h1>
  <p class="sub">Enter the code shown on your device to continue.</p>
  ${options.error ? `<div class="err" role="alert">${escapeHtml(options.error)}</div>` : ''}
  <form method="post" action="${escapeHtml(options.actionPath)}">
    <input type="hidden" name="${DEVICE_FIELDS.step}" value="lookup" />
    <label for="el-usercode">Code</label>
    <input id="el-usercode" type="text" name="${DEVICE_FIELDS.userCode}" autocomplete="off"
           autofocus inputmode="text" placeholder="BCDF-GHJK" class="mono"
           value="${escapeHtml(options.userCode ?? '')}" />
    <button class="primary" type="submit">Next</button>
  </form>
  ${footer(options.tenantId, options.issuer)}`;
  return page('Enter code', 'Entra Local', body, 'Enter device code');
}

export interface DeviceConsentOptions {
  /** Form POST target (`/{tenant}/oauth2/v2.0/devicecode/verify`). */
  actionPath: string;
  /** Signed `DeviceApprovalState` (`{ userCode, sid }`), re-verified server-side. */
  signedState: string;
  /** The requesting app's display name. */
  appName: string;
  /** The requested scopes (informational; auto-consent). */
  scopes: readonly string[];
  /** The signed-in approver's UPN. */
  username: string;
  tenantId: string;
  issuer: string;
}

/** Render the device-approval consent screen (`decide` step: Approve / Deny). */
export function renderDeviceConsent(options: DeviceConsentOptions): string {
  const scopeList =
    options.scopes.length > 0
      ? `<ul class="scopes">${options.scopes
          .map((s) => `<li class="mono">${escapeHtml(s)}</li>`)
          .join('')}</ul>`
      : '';
  const body = `${securityCallout()}
  <h1>Approve sign-in</h1>
  <p class="sub"><span class="mono" style="font-size:13px">${escapeHtml(options.appName)}</span>
     is requesting to sign in as
     <span class="mono" style="font-size:13px">${escapeHtml(options.username)}</span>.</p>
  ${scopeList}
  <form method="post" action="${escapeHtml(options.actionPath)}">
    <input type="hidden" name="${SIGNIN_FIELDS.state}" value="${escapeHtml(options.signedState)}" />
    <input type="hidden" name="${DEVICE_FIELDS.step}" value="decide" />
    <button class="primary" type="submit" name="${DEVICE_FIELDS.decision}" value="approve">Approve</button>
    <button class="primary" type="submit" name="${DEVICE_FIELDS.decision}" value="deny"
            style="background:var(--neutral-40);margin-left:8px">Deny</button>
  </form>
  ${footer(options.tenantId, options.issuer)}`;
  return page('Approve sign-in', options.appName, body, 'Approve device sign-in');
}

export interface DeviceResultOptions {
  heading: string;
  message: string;
  tenantId: string;
  issuer: string;
}

/** Render a terminal device-approval result page (success / denied). */
export function renderDeviceResult(options: DeviceResultOptions): string {
  const body = `<h1>${escapeHtml(options.heading)}</h1>
  <p class="sub">${escapeHtml(options.message)}</p>
  ${footer(options.tenantId, options.issuer)}`;
  return page(options.heading, 'Entra Local', body, escapeHtml(options.heading));
}
