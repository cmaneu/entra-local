# Feature #40 — Sign-in session parity and e-mail OTP sign-in

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Sign-in session parity and e-mail OTP sign-in" in [roadmap](roadmap.md).
- **Dependencies:** [#6](2026-06-22_06-auth-code-pkce-signin.md) (authorize and the SSO session),
  [#9](2026-06-22_09-userinfo-logout.md) (logout clears the session),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (user flows), [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) and
  [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) (code delivery seam).
- **Status:** ✅ Implemented. Items marked **P** are provisional.

> MSAL silent flows (`ssoSilent`, `acquireTokenSilent` through a hidden iframe) depend on `prompt=none`, `max_age` and
> `login_hint` behaving like Entra, and External ID user flows can sign users in with an e-mail one-time passcode
> instead of a password. User documentation: [`docs/sign-in-behaviour.md`](../docs/sign-in-behaviour.md).

---

## Scope

### In scope

- **SSO session.** The `el_session` cookie (HttpOnly, `SameSite=Lax`) and its session row are the SSO session
  (`resolveSession` in `src/identity/authorize.ts`). A later `/authorize` that carries it is signed in silently.
- **`max_age=<seconds>`.** Digits only (up to 10); a malformed value is a redirect error `invalid_request`. A session
  older than `max_age` (age = now minus the session's creation time) is not reused. The ID token then carries
  `auth_time`; without `max_age` the claim is present only when configured as an optional claim.
- **`auth_time`** is the interactive sign-in time (session creation), also on silent re-use. It is stored on the
  authorization code (migration 8, `authorization_codes.auth_time`).
- **`login_hint`.** Prefills the sign-in page. A session for a **different** account (UPN, mail or sign-in identity,
  any case) is not reused.
- **`prompt`.** `none`: silent only. `login` and `select_account`: ignore the session. `create`: sign-up (when
  enabled). `consent`: accepted and ignored (**P**, no consent screen).
- **`prompt=none` without a usable session** (no cookie, expired, older than `max_age`, other account): redirect with
  `error=login_required` and `AADSTS50058: A silent sign-in request was sent but no user is signed in. …` in the
  request's `response_mode` (a `form_post` error is returned as an auto-submitting form).
- **E-mail OTP sign-in.** `userFlows[].signInMethod` is `emailPassword` (default) or `emailOtp` (naming **P**). For
  the flow's apps:
  - **Hosted:** `/authorize` shows an e-mail page (prefilled from `login_hint`, no password field, no account
    picker), then the code page; a correct code signs the user in (SSO cookie included). The code travels through the
    shared delivery seam (log, `GET /admin/api/outbox` with `requestType: signIn`, simulated-e-mail panel, OnOtpSend
    callout) and is signed into a second state `__el_ss`; a tampered state is refused. The code is single-use: a
    per-attempt ledger (the attempt id `fid` is in `__el_ss`; the newest code of each attempt is kept in memory)
    refuses a replayed code and a code a resend replaced, with the wrong-code page. When `SELF_SERVICE_SIGNUP` is
    on, the e-mail page offers "No account? Create one" (the same link as the password page, resuming the signed
    authorize state); an unknown e-mail typed there is still refused (**P**: Entra would offer sign-up). Sign-up in
    an `emailOtp` app collects no password.
  - **Native:** `/challenge` chooses `oob` even for accounts with a password; apps outside the flow still get
    `password`.

### Out of scope

- `prompt=consent` screens, `ui_locales`, `acr_values`, `claims` parameter, `id_token_hint`.
- MFA on top of e-mail OTP (see [MFA](2026-12-08_40-external-id-mfa-email-otp.md): not applicable for these apps).

## Error cases

| Situation | Result |
|---|---|
| `max_age` not a non-negative integer | redirect error `invalid_request` |
| `prompt=none`, no usable session | `login_required`, `AADSTS50058` |
| e-mail OTP: unknown e-mail | page "couldn't find an account", no code sent (**P**) |
| e-mail OTP: wrong code | page again with an error, no session |
| e-mail OTP: replayed code, or a code a resend replaced | the same wrong-code page, no session |
| e-mail OTP: delivery fails (callout) | error page instead of the code page |

## Acceptance criteria

1. A second `/authorize` with the cookie issues a code without a page; `prompt=login` shows the sign-in page anyway;
   a `form_post` silent sign-in answers with an auto-submitting form.
2. `prompt=none` without a session, and after `/logout`, redirects with `login_required` / `AADSTS50058` in the
   requested response mode.
3. `max_age=abc` is `invalid_request`; a session within `max_age` is reused, an older one forces a sign-in page (or
   `login_required` with `prompt=none`).
4. With `max_age` the ID token carries `auth_time` equal to the sign-in time; without it the ID token has no
   `auth_time`.
5. A `login_hint` for another account does not reuse the session; a hint for the signed-in account, in any case,
   keeps the silent sign-in.
6. For an app in an `emailOtp` flow the hosted page is the prefilled e-mail page; e-mail then code delivers one
   `signIn` code (outbox entry `surface: hosted`), redirects with an authorization code that redeems for tokens, and
   sets `el_session`.
7. A wrong code, an unknown e-mail, a tampered state and a failing sender behave as in the error table.
8. Apps outside the flow, and flows with `emailPassword`, keep the normal sign-in page; an `otp` marker for such an
   app is ignored.
9. Native `/challenge` for an app in an `emailOtp` flow answers `oob` for an account that has a password; for an
   app outside the flow it answers `password`.
10. Replaying a code that already signed in, and posting a code that a resend replaced, both show "That code is incorrect."
    and set no session; with `SELF_SERVICE_SIGNUP` on the e-mail page carries the "Create one" link (absent with it
    off); sign-up in an `emailOtp` app asks no password with `REQUIRE_PASSWORD` on, and the native `oob` grant is
    single-use too (`test/integration/email-otp-signin.test.ts`).

## Tests

- Integration: `test/integration/sign-in-behaviour.test.ts` (`SSO session`, `max_age and auth_time`,
  `login_hint against the session`), `test/integration/email-otp-signin.test.ts` (hosted and native).
- E2E: `test/e2e/auth-code.e2e.ts` and `test/e2e/msal-compat.e2e.ts` exercise the silent flows with real MSAL.
