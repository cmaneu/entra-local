import type { ResolvedIdentityProvider } from '../../config/directoryFile.js';
import { escapeHtml, page } from '../signinPage.js';
import { simulatePath } from './providers.js';

/** Form fields of the simulated provider page. */
export const FED_FIELDS = {
  state: '__el_state',
  profile: '__el_profile',
  email: '__el_fed_email',
  name: '__el_fed_name',
} as const;

const FED_STYLE = `
  .fedbtn{display:block;width:100%;text-align:center;margin:0 0 8px;padding:8px 12px;
          border:1px solid var(--neutral-60);border-radius:var(--r-md);background:var(--surface);
          color:var(--neutral-10);font-size:14px;font-weight:600;text-decoration:none;font-family:inherit;}
  .fedbtn:hover{background:var(--neutral-95);}
  .fedsep{font-size:12px;color:var(--neutral-40);text-align:center;margin:14px 0 10px;}
  .simnote{background:var(--primary-90);border-radius:var(--r-md);padding:10px 14px;font-size:12.5px;
           color:var(--neutral-20);margin:0 0 16px;}
`;

/** "Continue with <provider>" links for the sign-in page. Empty when no provider is offered. */
export function renderFederationButtons(
  tenant: string,
  idps: readonly ResolvedIdentityProvider[],
  signedState: string,
): string {
  if (idps.length === 0) return '';
  const links = idps
    .map(
      (d) =>
        `<a class="fedbtn" data-testid="el-idp-${escapeHtml(d.id)}" href="${escapeHtml(
          `${simulatePath(tenant, d.id)}?state=${encodeURIComponent(signedState)}`,
        )}">Continue with ${escapeHtml(d.displayName)}</a>`,
    )
    .join('\n    ');
  return `
  <style>${FED_STYLE}</style>
  <div class="fedsep">or</div>
  <div class="fedlist">
    ${links}
  </div>`;
}

export interface SimulatedProviderPageOptions {
  tenant: string;
  appName: string;
  idp: ResolvedIdentityProvider;
  signedState: string;
  error?: string | null;
}

/** The simulated provider's consent screen: pick a seeded profile or type an e-mail and name. */
export function renderSimulatedProviderPage(o: SimulatedProviderPageOptions): string {
  const initial = (s: string): string => escapeHtml((s.trim()[0] ?? '?').toUpperCase());
  const profiles = o.idp.profiles
    .map(
      (p) =>
        `<button class="acct" type="submit" name="${FED_FIELDS.profile}" value="${escapeHtml(p.sub)}" data-testid="el-fed-profile">
        <span class="avatar" style="background:var(--neutral-40)" aria-hidden="true">${initial(p.name)}</span>
        <span><span class="name">${escapeHtml(p.name)}</span><span class="upn">${escapeHtml(p.email)}</span></span>
      </button>`,
    )
    .join('\n');
  const body = `<div class="simnote" role="note"><strong>Simulated ${escapeHtml(o.idp.displayName)} — no network call.</strong>
    This page stands in for the real provider's sign-in and consent screen
    (idp <span class="mono">${escapeHtml(o.idp.issuer)}</span>).</div>
  <h1>Sign in with ${escapeHtml(o.idp.displayName)}</h1>
  <p class="sub">to continue to ${escapeHtml(o.appName)}</p>
  ${o.error ? `<div class="err" role="alert">${escapeHtml(o.error)}</div>` : ''}
  <form method="post" action="${escapeHtml(simulatePath(o.tenant, o.idp.id))}">
    <input type="hidden" name="${FED_FIELDS.state}" value="${escapeHtml(o.signedState)}" />
    ${profiles}
    ${profiles ? '<div class="divider"></div>' : ''}
    <label for="el-fed-email">Email</label>
    <input id="el-fed-email" type="email" name="${FED_FIELDS.email}" autocomplete="off" placeholder="person@example.com" />
    <label for="el-fed-name">Name</label>
    <input id="el-fed-name" type="text" name="${FED_FIELDS.name}" autocomplete="off" placeholder="Display name (optional)" />
    <button class="primary" type="submit" data-testid="el-fed-continue">Continue</button>
  </form>`;
  return page(
    `Sign in with ${o.idp.displayName}`,
    o.appName,
    body,
    `Simulated ${o.idp.displayName} sign-in`,
    FED_STYLE,
  );
}
