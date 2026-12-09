# Feature #40 — Self-service sign-up

- **Roadmap ref:** Iteration 5 — External ID parity & tooling.
- **Dependencies:** [#6](2026-06-22_06-auth-code-pkce-signin.md) (authorize + sign-in page),
  [#16](roadmap.md) (`REQUIRE_PASSWORD` password sign-in).
- **Status:** ✅ Complete.

> Microsoft Entra External ID (CIAM) lets a user create their own account during sign-in: the
> sign-in page offers "No account? Create one", the user proves ownership of an e-mail address with a
> one-time code and then fills in a profile. This feature adds a faithful local version so first-sign-in
> provisioning and e-mail claiming can be tested without a tenant. The emulator **never sends e-mail**:
> the code is shown on the page in a clearly labelled "Simulated e-mail" panel and logged.

---

## Goal / outcome

With `SELF_SERVICE_SIGNUP=true`, a client can send the user to the sign-up experience (via
`prompt=create` or the "Create one" link), the user registers a new account, and the original
authorize request completes with the new user signed in — authorization code, SSO session and
tokens exactly as after a normal sign-in. With the flag off (default) nothing changes: the sign-in
HTML and behaviour are identical to before and `prompt=create` is ignored.

## Scope

### In scope

- Config `selfServiceSignUp` / env `SELF_SERVICE_SIGNUP` (boolean, default `false`).
- "No account? Create one" on the account picker (few-users and many-users views) and on the password
  form (`REQUIRE_PASSWORD=true`), as a small POST form carrying the existing signed `__el_state` plus
  `__el_flow=signup`.
- `prompt=create` on `/authorize`: goes straight to sign-up and skips SSO (an existing session does not
  auto-complete the request).
- Steps (all `POST /{tenant}/oauth2/v2.0/authorize`): e-mail → duplicate check → verification code →
  profile (→ password + confirmation in password mode) → create user → complete sign-in.
- Simulated e-mail panel (`data-testid="el-simulated-code"` on the code element), code logged at info
  level, "Resend code".
- Unit, integration and real-`msal-browser` e2e tests; `docs/self-service.md`.

### Out of scope

- Sending real e-mail, SMS, social identity providers, custom attributes, user flows/policies,
  CAPTCHA, rate limiting.
- Password reset (separate feature: [password reset](2026-12-05_40-external-id-password-reset.md)).
- Admin-API/portal changes; sign-up for the device-code approval page.

> **Superseded by.** Of the items above, custom attributes and user flows are now covered by
> [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) and [hosted sign-up through user flows](2026-12-08_40-external-id-hosted-signup-user-flows.md),
> social identity providers by [simulated federation](2026-12-08_40-external-id-federation.md), and callouts around the
> attribute step by [attribute collection callouts](2026-12-08_40-external-id-attribute-collection-callouts.md). The list
> above states the scope of this feature when it was written.

## Contract

### Config

| Key (file) | Env | Default | Notes |
|---|---|---|---|
| `selfServiceSignUp` | `SELF_SERVICE_SIGNUP` | `false` | Additive; off ⇒ no behaviour or HTML change. |

### Entry points (flag on)

- `GET|POST /authorize` with `prompt=create` renders the sign-up e-mail step (prefilled from
  `login_hint`). With the flag off `prompt=create` behaves as an unknown prompt value.
- Sign-in pages render a POST form `{ __el_state, __el_flow=signup, __el_ss_email=<hint> }`
  (`data-testid="el-create-account"` button). A `__el_flow` marker while the flag is off re-renders the
  normal sign-in page with no state change.

### Steps and form fields

`__el_state` (the original signed authorize snapshot) and `__el_flow=signup` are on every step.
`__el_ss_step` selects the step; `__el_ss` is the flow's own signed state.

| Step (`__el_ss_step`) | Input | Result |
|---|---|---|
| _(absent)_ | `__el_ss_email?` | E-mail page. |
| `email` | `__el_ss_email` | Invalid → error on the same page. Existing UPN or mail (any case) → "An account with this email address already exists." + "Sign in instead". Otherwise a 6-digit code is generated and the "Verify your email" page is shown. |
| `resend` | `__el_ss` (step `code`) | New code, same e-mail, state expiry unchanged. |
| `code` | `__el_ss` (step `code`), `__el_code` | Wrong/expired code → page re-rendered with an error (200); correct → profile page with a new `__el_ss` whose step is `verified`. |
| `profile` | `__el_ss` (step `verified`), `__el_given`, `__el_surname`, `__el_displayname?`, and `__el_newpassword` + `__el_confirm` in password mode | Validation errors re-render the page. Duplicates are re-checked, then the user is created and sign-in completes. |
| `signin` | `__el_ss_email?` | Back to the normal sign-in page with the e-mail as login hint. |

### State

`__el_ss` is signed with `createSignedStateSigner` (HMAC-SHA256, per-process key) and carries
`{ flow, fid, email, exp, step, codeHash, codeExp }`:

- `email` is lower-cased and trimmed; after the e-mail step it is **only** read from the signed
  state — a changed e-mail field at later steps is ignored.
- `codeHash` = SHA-256 of `flow \n email \n code`. It is **not** a secrecy measure: the code is shown on
  the page by design and an unsalted hash of a 10^6 code space is trivially reversible. It only binds the
  code to the flow and e-mail it was issued for.
- `codeExp` = issue time + 10 minutes; `exp` = first-step time + 15 minutes (whole attempt).
- `step` is `code` when issued by the e-mail/resend steps and becomes `verified` **only** in the
  code-check branch; the `profile` step requires `verified`. A state signed at the e-mail step can
  therefore not reach the profile step.
- Any verification failure, tampered/missing `__el_ss`, or expired state renders the 400 error page.
- Client and redirect URI are re-validated against the store at **every** step; a removed client or
  redirect URI yields 400 and creates nothing.

- `fid` identifies the attempt and is kept across resends. An in-memory ledger holds the newest code hash per
  `fid`; the code-check branch accepts a code only when it is that one and consumes it. A replayed code, or one a
  resend replaced, re-renders the "incorrect code" page like a wrong code. A restart empties the ledger, which
  only ends attempts in flight.
- `__el_ss` is **not bound to `__el_state`** (or to a browser session), and the `verified` state can be posted
  again within its 15-minute lifetime (only the code is single-use). Accepted for a development tool; the
  e-mail/duplicate checks and client/redirect re-validation still apply.

### Created user

`id` random (UUID `oid`), `userPrincipalName` = `mail` = lower-cased e-mail, `displayName` = entered or
`"<given> <surname>"`, `givenName`, `surname`, `accountEnabled=true`, password only in password mode
(shared password policy: 8-256 characters, at least 3 of 4 character classes; must match its confirmation). Sign-in then completes through the shared
`completeSignIn` (SSO session cookie, recent-account cookie, code to the validated `redirect_uri`
with `state`).

### Security notes

Device-code approval pages (#15) offer neither sign-up nor password reset.

Every echoed value (e-mail, names, errors) is HTML-escaped. This is a development emulator: the code is
visible on the page by design, so sign-up proves nothing about e-mail ownership; do not expose the port.

## Designer follow-up

The "Simulated e-mail" panel (dashed amber box, large monospaced code) and the link-style buttons were
built from the existing DESIGN.md tokens without a designer pass. Ask the designer to review the panel
and, if wanted, add it to DESIGN.md.

## Acceptance criteria

1. Flag off: sign-in HTML contains no sign-up link/markup; `prompt=create` is ignored; a forged
   `__el_flow=signup` POST re-renders sign-in with no state change.
2. Flag on: the link appears in the account picker (both views) and the password form; `prompt=create`
   goes straight to sign-up and skips SSO.
3. Happy path in both modes ends with a redirect to the validated redirect URI carrying `code` and
   `state`, and the code redeems at `/token` (PKCE) for tokens whose `oid`/`preferred_username` belong to
   the new user; in password mode the new password signs in via the password form.
4. Duplicates are rejected on UPN and on mail, case-insensitively, at the e-mail step and again at the
   final step.
5. "Sign in instead" prefills the matched account's stored UPN (which may differ in case, or from the mail).
6. Wrong code, expired code (10 min) and expired state (15 min) are rejected; resend issues a working code.
7. Tampered `__el_ss`/`__el_state`, a state that skipped the code step, and a client/redirect URI removed
   between steps are rejected with 400 and create no user; a changed e-mail at the profile step is ignored.
8. Password policy (length, match) and required names are enforced.
9. Real `@azure/msal-browser` `loginRedirect({ prompt: 'create' })` completes sign-up and receives
   JWKS-verifiable tokens (e2e).
10. The code is single-use: replaying an accepted code, and posting a code a resend replaced, both re-render the
    "incorrect code" page and do not reach the profile step; the fresh code after a resend still works
    (`test/integration/self-service-signup.test.ts`).
11. `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` are green.
