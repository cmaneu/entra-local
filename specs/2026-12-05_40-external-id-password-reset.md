# Feature #40 — Password reset

- **Roadmap ref:** Iteration 5 — External ID parity & tooling.
- **Dependencies:** [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) (self-service state machine and simulated
  e-mail code; this feature is stacked on it), [#16](roadmap.md) (`REQUIRE_PASSWORD`).
- **Status:** ✅ Complete.

> Entra External ID offers self-service password reset (SSPR) for e-mail + password accounts. This
> feature adds a local version: "Forgot password?" → e-mail → simulated one-time code → new password →
> signed in. Like sign-up, the emulator never sends e-mail; the code is shown on the page and logged.

---

## Goal / outcome

With `REQUIRE_PASSWORD=true` and `PASSWORD_RESET=true`, a user who forgot their password can set a new
one from the sign-in page and is then signed in, completing the original authorize request. With either
flag off nothing changes.

## Scope

### In scope

- Config `passwordReset` / env `PASSWORD_RESET` (boolean, default `false`).
- "Forgot password?" on the password form, **only** when `REQUIRE_PASSWORD` and `PASSWORD_RESET` are on.
- Steps (POST `/authorize`, `__el_flow=reset`): e-mail (prefilled with the typed username) → account
  lookup → simulated code (same component as sign-up) → new password + confirmation (same policy as
  sign-up: the shared password policy, must match) → update password → complete sign-in.
- Unit, integration and real-`msal-browser` e2e tests; documentation in `docs/self-service.md`.

### Out of scope

- Real e-mail, MFA, password history/complexity beyond length, account lockout, rate limiting.
- Revoking existing refresh tokens or sessions after a reset (existing tokens keep working).
- Reset in the account-picker mode (accounts there have no password).

## Contract

### Config

| Key (file) | Env | Default | Notes |
|---|---|---|---|
| `passwordReset` | `PASSWORD_RESET` | `false` | Additive. Effective only with `requirePassword`. |

### Behaviour

- The link is a button inside the sign-in form (`name=__el_flow value=reset`, placed after the
  **Sign in** button so Enter still signs in), so the typed username is posted and prefills the e-mail step.
- A POST carrying `__el_flow=reset` while the feature is not effective (either flag off) re-renders the
  normal sign-in page with no state change.
- Lookup matches **enabled** accounts by UPN or `mail`, case-insensitively. Unknown or disabled accounts
  give "We couldn't find an account with that email address." (explicit, as in External ID).
- State reuses `__el_ss` from self-service sign-up with `flow: 'reset'` and the resolved `userId`. The code hash is bound to
  the flow; `step` becomes `verified` only in the code-check branch; the `password` step requires
  `verified` and `flow === 'reset'`, so neither an e-mail-step state nor a sign-up state can reach it.
- At the final step the account is re-read: it must still exist, be enabled and belong to the tenant.
  Client and redirect URI are re-validated at every step (400 otherwise).
- Success: `users.update(id, { password })` then the shared `completeSignIn` (session cookie, recent-account
  cookie, authorization code to the validated redirect URI).

### Security notes

The state-handling caveats of [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) apply unchanged: the code hash only
binds code, flow and e-mail (it is not secret — the code is displayed), and `__el_ss` is not single-use or
bound to `__el_state`. Device-code approval pages (#15) offer neither sign-up nor password reset.
Back to sign-in ("Sign in" on the e-mail step) hints the matched account's stored UPN, because password
sign-in matches the UPN exactly while reset matches UPN or `mail` case-insensitively.

`PASSWORD_RESET=true` lets **anyone who can reach the port take over any account**: the code is shown
on the page and no ownership proof exists. Development only; never enable it on a shared or exposed
instance. A reset of a seeded user changes the stored hash until the database is reset.

## Designer follow-up

"Forgot password?" is a link-style button below "Sign in" and the new-password page reuses the sign-up
layout; both use existing DESIGN.md tokens without a designer pass. Include them in the designer review
requested for self-service sign-up.

## Acceptance criteria

1. Visibility matrix: the link appears only with both flags on; never in picker mode; flags off ⇒ HTML
   unchanged; a forged `__el_flow=reset` POST with either flag off re-renders sign-in and changes nothing.
2. Unknown, disabled, and invalid e-mails are rejected; UPN and mail matches work in any case.
3. Wrong code is rejected; skipping the code step, tampered/missing `__el_ss`, a replayed sign-up state,
   and a client/redirect URI removed between steps are rejected with 400 without changing the password.
4. Policy (length, mismatch) is enforced; the account being disabled before the last step is rejected.
5. Success: the new password verifies, the old one fails, an authorization code is issued and redeems.
6. Real `@azure/msal-browser` e2e: password form → "Forgot password?" → code → new password → tokens
   verified against JWKS.
7. The code is single-use (same `fid` ledger as sign-up): replaying an accepted code, and posting a code a resend
   replaced, both re-render the "incorrect code" page and do not reach the new-password step; the fresh code after
   a resend still works (`test/integration/password-reset.test.ts`).
8. `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` are green.
