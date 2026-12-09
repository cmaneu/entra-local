# Hosted sign-in behaviour (SSO session, `prompt`, `max_age`, e-mail OTP)

How `/authorize` behaves for the hosted sign-in pages. Entra ID / External ID fidelity notes are
marked **provisional** where Microsoft Learn does not pin the behaviour down.

## SSO session

A successful interactive sign-in sets the `el_session` cookie (HttpOnly, `SameSite=Lax`, 8 h) and
stores a session row. A later `/authorize` that carries the cookie signs in silently: it issues a
code without showing a page. `/logout` deletes the row and clears the cookie, so the next request is
interactive again. MSAL `acquireTokenSilent` / `ssoSilent` (hidden iframe, `prompt=none`) depend on
this.

## Parameters

| Parameter | Behaviour |
| --- | --- |
| `prompt=none` | Silent only. Without a usable session: redirect with `error=login_required` and `AADSTS50058` in `error_description` (in the request's `response_mode`; `form_post` errors are sent as query). |
| `prompt=login`, `select_account` | Ignore the session and show the sign-in page. |
| `prompt=create` | Self-service sign-up (when enabled). |
| `prompt=consent` | Accepted and ignored (no consent screen; **provisional**). |
| `login_hint` | Prefills the sign-in page. A session for a **different** account (UPN, mail or sign-in name, any case) is not reused: interactive sign-in, or `login_required` with `prompt=none`. |
| `max_age=<seconds>` | A session older than this is not reused (same outcomes as above). A malformed value is `invalid_request`. The ID token then carries `auth_time`. |
| `response_mode` | `query`, `fragment`, `form_post`; anything else is `invalid_request`. |
| `state`, `nonce` | Echoed on every response / put in the ID token. |
| `domain_hint` | A hint equal to the `idp` value or id of a simulated federated identity provider offered to the app skips the picker and goes to that provider (see [federation](federation.md)); any other value is ignored. |
| `ui_locales` | Accepted and ignored. |

## Disabled or deleted users

Every grant re-checks the user. A user disabled after sign-in is refused at the redemption of an authorization
code, a device code and a refresh token with `invalid_grant`, `error_codes [50057]` and `AADSTS50057: The user
account is disabled.`; a user deleted in between gets `[50034]` and `AADSTS50034: The user account does not exist
in this directory.` Native authentication answers the same codes at its token endpoint (see
[native authentication](native-auth.md#errors)).

`auth_time` is the interactive sign-in time (the session's creation), also on silent re-use. Without
`max_age` the claim appears only if configured as an optional claim (as before).

## Email one-time passcode (passwordless)

External ID user flows can sign users in with "Email with one-time passcode". In the directory file:

```json
"userFlows": [
  { "displayName": "Customers", "applications": ["<appId>"], "signInMethod": "emailOtp" }
]
```

`signInMethod` is `emailPassword` (default, today's behaviour) or `emailOtp` (**provisional**
naming; chosen to match the Graph "email with one-time passcode" identity provider). For the flow's
apps:

- **Hosted**: `/authorize` shows an e-mail page (prefilled from `login_hint`), then the code page.
  The code is delivered through the same seam as sign-up: logged, listed at `/admin/api/outbox`
  (`requestType: signIn`), shown in the simulated-e-mail panel, and sent through the OnOtpSend
  callout when one is configured. A correct code signs the user in (SSO cookie included). The code is
  single-use: replaying it, or posting a code that a resend replaced, shows "That code is incorrect." (the
  newest code of each attempt is held in memory, so a restart ends the attempts in flight). An unknown
  e-mail shows "couldn't find an account" and sends nothing. With `SELF_SERVICE_SIGNUP` on, the page also
  offers "No account? Create one" (**provisional**: real Entra may start sign-up from the e-mail step itself
  instead of refusing); sign-up in an `emailOtp` app collects no password.
- **Native authentication**: `/challenge` chooses `oob` even for accounts that have a password. The `oob` code is
  single-use: replaying it is `invalid_grant` / `invalid_oob_value`.
