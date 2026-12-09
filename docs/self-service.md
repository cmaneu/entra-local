# Self-service sign-up and password reset

Microsoft Entra External ID lets people create their own account while signing in, and reset a
forgotten password. Entra Local can emulate both journeys so you can test first-sign-in provisioning,
e-mail claiming and password recovery locally.

Both are **off by default**: with the flags off the sign-in page and behaviour are exactly what they
were before, and `prompt=create` is ignored. [Password reset](#password-reset) is described below.

## Sign-up

> Entra Local **never sends e-mail**. The verification code is shown on the page in a panel labelled
> "Simulated e-mail — Entra Local does not send e-mail" and is logged at `info` level. Self-service
> sign-up therefore proves nothing about e-mail ownership. Keep the port on `localhost` or an isolated
> container.

### Enable it

| Environment variable | Config file key | Default |
|---|---|---|
| `SELF_SERVICE_SIGNUP` | `selfServiceSignUp` | `false` |

```bash
SELF_SERVICE_SIGNUP=true pnpm start
# Docker
docker run -p 8443:8443 -e SELF_SERVICE_SIGNUP=true ghcr.io/cmaneu/entra-local
```

It works with both sign-in modes: the passwordless account picker (default) and the password form
(`REQUIRE_PASSWORD=true`). In password mode the sign-up asks for a password and a confirmation, except for an
app in an `emailOtp` user flow (those accounts never use a password); in picker mode the created account has
no password. The hosted e-mail OTP sign-in page of an `emailOtp` app also shows "No account? Create one" when
`SELF_SERVICE_SIGNUP` is on (it resumes the same sign-in request, with the typed e-mail as the hint). The code
of that OTP sign-in is single-use: replaying it, or posting a code that a resend replaced, shows "That code is
incorrect." (the sign-up and password-reset codes behave the same, see [how it is protected](#how-it-is-protected); see [sign-in behaviour](sign-in-behaviour.md#email-one-time-passcode-passwordless)).

### The journey

1. **Entry.** Either your app sends `prompt=create` (MSAL: `loginRedirect({ scopes, prompt: 'create' })`)
   — which goes straight to sign-up and skips single sign-on — or the user selects **Create one** under
   "No account?" on the account picker or password form. A `login_hint` pre-fills the e-mail.
2. **E-mail.** The address is checked against existing users' user principal name, `mail` **and** sign-in
   identities, case-insensitively (the same check as native sign-up). If it exists the page says "An account with this email address already exists." and
   offers **Sign in instead**, which returns to sign-in with the matched account's stored user principal name as the
   hint (password sign-in matches the UPN exactly, so `Alice@Contoso.com` is hinted as stored).
3. **Verify your email.** A random 6-digit code is generated. It is shown in the simulated e-mail panel
   (`data-testid="el-simulated-code"` on the code element, handy for browser tests) and logged. It expires
   after 10 minutes; **Resend code** issues a new one. A wrong code asks you to resend.
4. **Profile.** What the page asks for depends on the app (see [User flows](#user-flows)): by default given
   name, surname and display name (default "given surname"). In password mode it also asks for a password and
   confirmation (8-256 characters, at least 3 of: lowercase, uppercase, digit, symbol; must match), except for
   an app in an `emailOtp` flow. The verified e-mail cannot be changed.
5. **Done.** The user is created (random object id; user principal name and `mail` are the lower-cased
   e-mail, plus an `emailAddress` sign-in identity with the tenant domain as issuer) and the original authorize request completes as a normal sign-in: SSO session, authorization
   code to your redirect URI, tokens from `/token`.

The whole attempt must finish within 15 minutes.

### User flows

If the [directory file](directory-file.md) assigns the app (`client_id`) to a user flow, the profile step
shows that flow's attributes and creates the user exactly as [native sign-up](native-auth.md#sign-up) does:

| Attribute | Input |
|---|---|
| `givenName`, `surname`, `displayName` | text (the usual fields) |
| custom `string` | text |
| custom `boolean` | checkbox (a required consent must be checked) |
| custom `int64` | number |

Every attribute of the flow is required and marked with `*`. A missing or invalid value shows the page again
with an error and the typed values; the custom attributes are stored on the user (read them with Graph
`$select=extension_<appId>_<Name>`). Without a `displayName` attribute the display name is "given surname".

An app in no flow keeps the plain form: given name and surname required, display name optional. It still gets
the `emailAddress` identity.

### How it is protected

Each step is a `POST` to `/authorize` carrying the original signed `__el_state` and a second signed state
`__el_ss` (flow, e-mail, expiry, a hash that binds the code to the flow and e-mail, step marker). The step marker only becomes
`verified` when the correct code is entered, so a state from the e-mail step cannot be replayed at the
profile step. The client and redirect URI are re-checked at every step, duplicates are re-checked right
before the user is created, and every echoed value is HTML-escaped. The code itself is shown on the page by design, so the hash is
not a secrecy measure. The e-mail code is single-use: `__el_ss` carries an attempt id (kept across resends), an
in-memory ledger holds the newest code of each attempt, and a verified code is consumed. Replaying a code, or
posting one a resend replaced, shows the same "That code is incorrect" page as a wrong code (a restart ends the
attempts in flight). The state is otherwise not single-use (the `verified` state can be posted again until it
expires) and not bound to the browser session (accepted for a development tool).

The device-code approval pages offer neither sign-up nor password reset.

The same switches also gate the [native authentication](native-auth.md#sign-up) sign-up and reset
(`SELF_SERVICE_SIGNUP`; `PASSWORD_RESET` with `REQUIRE_PASSWORD`), which share the user-flow behaviour above.

Verification codes also go to the in-memory outbox: `GET /admin/api/outbox?to=<e-mail>` lists them
(newest first, last 100, hosted flows record `surface: "hosted"` with `requestType` `signUp` or
`passwordReset`), which is easier than scraping the page in tests. See [native authentication](native-auth.md#reading-codes).

With [`OTP_SEND_CALLOUT_URL`](otp-send-callout.md) set, each code is first posted to your endpoint; the
page shows the code (and the outbox records it) only when that call succeeds, otherwise the user sees the
error page "We could not send the verification code. Please try again.".

Spec: [`specs/2026-12-05_40-external-id-self-service-signup.md`](../specs/2026-12-05_40-external-id-self-service-signup.md).

## Password reset

With `REQUIRE_PASSWORD=true` and `PASSWORD_RESET=true` the password sign-in form shows **Forgot password?**
(never in the passwordless account-picker mode).

| Environment variable | Config file key | Default |
|---|---|---|
| `PASSWORD_RESET` | `passwordReset` | `false` |

> **Warning — development only.** With `PASSWORD_RESET=true`, anyone who can reach the emulator's port
> can take over **any** account: the verification code is displayed on the page, so nothing proves
> ownership of the e-mail address. Never enable it on a shared, exposed or long-lived instance.

1. **Forgot password?** starts the flow; the e-mail field is prefilled with the username you typed.
2. **E-mail.** Looked up among **enabled** accounts by user principal name or `mail`, case-insensitively.
   An unknown address shows "We couldn't find an account with that email address."
3. **Verify your email.** The same simulated e-mail panel and code as sign-up (6 digits, 10 minutes, resend).
4. **New password** and confirmation (8-256 characters, at least 3 of: lowercase, uppercase, digit, symbol; must match).
5. **Done.** The password is updated and the user is signed in: the original authorize request completes
   as after a normal sign-in. Existing refresh tokens and sessions are **not** revoked.

> **Password characters.** Any non-alphanumeric character counts as a symbol and Unicode is accepted, also in
> reset. External ID allows Unicode for users created through self-service sign-up or Graph, and its
> [password policy](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-password-ban-bad-combined-policy) does not settle password reset.

> **Seed files.** If the account is declared in a directory seed file (the `SEED_FILE` feature) and the file
> sets a password for it, that password is applied again on the next start and overwrites a password you
> reset here.

The same signed-state protections apply (a state from the e-mail step cannot skip the code, and a
sign-up state cannot be replayed into the reset). Resetting the password of a seeded account changes
the stored hash until the database is reset.

Spec: [`specs/2026-12-05_40-external-id-password-reset.md`](../specs/2026-12-05_40-external-id-password-reset.md).

## Email one-time passcode sign-in

A user flow with `"signInMethod": "emailOtp"` replaces the hosted password / picker page with
e-mail -> simulated code -> signed in, using the same code delivery (outbox, OnOtpSend callout) as
sign-up. See [sign-in-behaviour.md](sign-in-behaviour.md#email-one-time-passcode-passwordless).
