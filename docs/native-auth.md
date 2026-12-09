# Native authentication

Microsoft Entra External ID *native authentication* lets an app render its own sign-in UI and call the
identity service directly (`initiate`, `challenge`, `token`) instead of redirecting the browser. Entra
Local emulates sign-in, sign-up and password reset through it, so you can develop and test such a client
locally.

It is **off by default**: with the flag off nothing changes for existing clients.

> **Warning: development only.** Entra Local never sends e-mail. One-time codes are written to the log
> and to an unauthenticated outbox at `/admin/api/outbox`, so anyone who can reach the port can read
> them. Keep the port on `localhost` or an isolated container.

## Enable it

| Environment variable | Config file key | Default |
|---|---|---|
| `NATIVE_AUTH` | `nativeAuth` | `false` |

```bash
NATIVE_AUTH=true pnpm start
```

Sign-up and password reset need their own settings as well:

| Flow | Needs | With the setting off, `start` answers |
|---|---|---|
| Sign-up | `NATIVE_AUTH` and `SELF_SERVICE_SIGNUP` | `{ "challenge_type": "redirect" }` |
| Password reset | `NATIVE_AUTH`, `PASSWORD_RESET` and `REQUIRE_PASSWORD` | `invalid_request` (90100): reset is not enabled |

With `REQUIRE_PASSWORD` on, sign-up also collects a password (`credential_required`); with it off the new
account has no password unless one was given at `start`, and signs in with a code. An app in an `emailOtp`
user flow never collects a password: no `credential_required`, the client need not offer `password` at `start`,
and a `password` sent there is ignored (**provisional**: real Entra may answer an error instead).

## Configure the client

- **Authority:** `https://localhost:<port>/<tenantId>` (or `http://` with `TLS_ENABLED=false`). The
  endpoints are `POST <authority>/oauth2/v2.0/initiate`, `/challenge` and `/token`.
- **Application:** any registered **public** client (a confidential client is refused). Give it the
  scopes you request, for example `openid profile offline_access api://<api-app-id>/<scope>`. The
  `client_id` must be a GUID: an empty or malformed one is `invalid_request`, a well-formed unknown one is
  `unauthorized_client`.
- **`challenge_type`:** the list you send (whitespace separated) may hold only `password`, `oob` and
  `redirect`, and must include `redirect` (`password oob redirect` is the usual value). An unsupported value
  is reported first (`invalid_request`, 90100), then a missing `redirect` (901007). `initiate` and the
  sign-up and reset endpoints require the list; sign-in `challenge` takes it as optional.
- **Users:** a user with a password signs in with the password; a user without a password gets a code
  sent to their e-mail address (`mail`, else an e-mail identity, else a user principal name containing
  `@`). The user name can be the user principal name, a sign-in identity (see the
  [directory file](directory-file.md)) or the e-mail address, in any case.

## The flow

1. `initiate` with `client_id`, `username`, `challenge_type`. Answers `{ "continuation_token": "..." }`,
   or `{ "challenge_type": "redirect" }` when the account cannot use any method the client offered.
2. `challenge` with `client_id`, `continuation_token` and, optionally, `challenge_type` (without it the list
   sent to `initiate` applies; it travels in the token). For a password user it answers
   `{ "challenge_type": "password", "continuation_token": "..." }`. For a code user it sends an 8-digit
   code and answers `{ "challenge_type": "oob", "continuation_token", "challenge_target_label",
   "code_length", "interval", ... }`. `challenge_target_label` masks the address: the local part keeps its
   first and last character and the domain is masked, with the top-level domain kept (`alice@contoso.com`
   becomes `a***e@co**o**.com`). Calling `challenge` again with the newest token sends a new code and
   **invalidates the earlier one**: only the code of the newest `challenge` of that attempt is accepted, even
   with an older token.
3. `token` with `client_id`, `continuation_token`, `grant_type=password` and `password`, or
   `grant_type=oob` and `oob`, plus `scope`. Answers the same token response as the hosted flow;
   `refresh_token` is included only when the scope has `offline_access`. Redeem it with the normal
   `refresh_token` grant.

A continuation token stays valid for 15 minutes and can be reused, so a client may retry the same token
after a wrong password or code. Tokens stop working when the emulator restarts.

**Password policy.** Sign-up and reset (and the hosted pages and Graph user writes) share one rule: 8 to 256
characters and at least 3 of the 4 classes lowercase, uppercase, digit and symbol. A script that creates users
with weaker passwords through these paths now gets an error; passwords set through the admin API or the
directory file are not checked.

## Sign-up

Endpoints: `POST <authority>/signup/v1.0/start`, `/challenge` and `/continue`. All take `client_id`; the
`challenge_type` list is required and must include `redirect`.

1. `start` with `username` (the e-mail address) and `challenge_type`, optionally `password` and `attributes`.
   Answers `{ "continuation_token" }`. An address that is already a user or a sign-in identity is
   `user_already_exists`; the address must look like `name@domain.tld`.
2. `challenge` with the token and `challenge_type`: sends an 8-digit code and answers the `oob` body (as for
   sign-in). Calling it again sends a new code and invalidates the earlier one.
3. `continue` with `grant_type=oob` and `oob`. The answer is the next need, as an error that carries a fresh
   `continuation_token` to continue with:
   - `credential_required`: send `grant_type=password` and `password` to `continue` with that token (you may
     also call `challenge` first; it answers `{ "challenge_type": "password" }`).
   - `attributes_required`: with `required_attributes` (`[{ "name", "type", "required": true }]`); send
     `grant_type=attributes` and `attributes`.
   - Otherwise `{ "continuation_token" }`: the account exists.
4. `token` with `grant_type=continuation_token`, `continuation_token` and `scope` signs the new user in.

**Attributes.** They come from the [user flow](directory-file.md) of the calling app; an app in no flow
collects `givenName` and `surname` (display name "given surname"). `attributes` is a JSON object in a string:
built-in attributes by name, custom attributes by wire name `extension_<extensionAppId without
dashes>_<Name>`. Values may be strings: booleans as `"true"` / `"false"`, int64 as `"42"`. A key the flow does
not collect (unknown, unprefixed, foreign-prefixed, or a built-in the flow lacks) is **ignored**; a wrong-typed
value of a collected attribute is `attribute_validation_failed` with `invalid_attributes: [{ "name" }]`; retry
with the token in the error (at `start` there is no token). A boolean that is not `true` counts as missing.

An early `password` or `attributes` at `start` is validated at once and kept, so the code can finish the
sign-up. The password is never stored in the token, only its scrypt hash.

## Password reset

Endpoints: `POST <authority>/resetpassword/v1.0/start`, `/challenge`, `/continue`, `/submit` and
`/poll_completion`.

1. `start` with `username` (user principal name, sign-in identity or e-mail) and `challenge_type`. With reset
   switched off it answers `invalid_request` (90100). An unknown or disabled account is `user_not_found`; an
   account without a password is `invalid_request` (500222); an account with nowhere to send a code, or a
   client that does not offer `oob`, gets `{ "challenge_type": "redirect" }`.
2. `challenge` with the token and `challenge_type`: sends the code and answers the `oob` body. Calling it again
   sends a new code and invalidates the earlier one.
3. `continue` with `grant_type=oob` and `oob` answers `{ "continuation_token", "expires_in": 600 }`; that
   token lives 600 seconds, the others 15 minutes.
4. `submit` with the token and `new_password` (see the password policy above) answers
   `{ "continuation_token", "poll_interval": 2 }`. The password is applied at once.
5. `poll_completion` with the token answers `{ "status": "succeeded", "continuation_token" }`.
6. `token` with `grant_type=continuation_token` and that token signs the user in.

Codes sent by sign-up and reset appear in the log and the outbox with `requestType` `signUp` /
`passwordReset` and `surface: "native"`.

## Multifactor authentication

When the calling app's [user flow](directory-file.md) sets `mfa.required`, a password sign-in needs a
second factor: an e-mail one-time passcode. See [multifactor authentication](mfa.md) for the model. Send
`capabilities=mfa_required` (a space-separated list; `registration_required` is accepted and ignored) to
`initiate`, then:

1. `token` with `grant_type=password` and the right password answers `400` `invalid_grant`, `suberror:
   mfa_required`, `error_codes: [50076]`, with a `continuation_token`.
2. `POST <authority>/oauth2/v2.0/introspect` with `client_id` and that token answers `{ "continuation_token",
   "methods": [ { "id", "challenge_type": "oob", "challenge_channel": "email", "login_hint" } ] }`
   (`login_hint` is the masked address).
3. `challenge` with the token and optionally `id` (the only method is the default when it is missing; an unknown
   `id` is `invalid_request`) sends an 8-digit code and answers the oob body with `binding_method: "prompt"`
   and `challenge_channel: "email"`. Calling it again resends and invalidates the earlier code.
4. `token` with `grant_type=mfa_oob`, `oob`, the token and `scope` issues the tokens, which carry `amr`
   `["pwd","mfa"]`. A wrong code is `invalid_grant` / `invalid_oob_value`.

A client that does not send `mfa_required` gets `{ "challenge_type": "redirect", "redirect_reason": "Client is
missing mfa_required capability" }` from `initiate` (web fallback), as does a user with no e-mail address to
send the code to. MFA applies after the password only; a user who signs in with an e-mail code is not asked.
An unknown `capabilities` value is `invalid_request` (90100). The `password` grant fails closed too: if MFA
applies but the sign-in did not advertise `mfa_required` (or the user has no method), it answers `invalid_grant`
(50076, no `suberror`, the text names the reason and says to use the web sign-in; provisional) instead of issuing
tokens.

## Reading codes

- **Log:** `[simulated e-mail] verification code for <address>: <code> (signIn, client <clientId>)` (the
  request type is `signIn`, `signUp` or `passwordReset`).
- **Outbox:** `GET /admin/api/outbox?to=<address>` answers `{ "value": [ { "id", "createdAt",
  "requestType", "channel", "to", "code", "clientId", "surface" } ] }`, newest first, the last 100,
  in memory only. `to` is a case-insensitive exact match. Hosted sign-up and password reset codes appear
  there too (`surface: "hosted"`).

With [`OTP_SEND_CALLOUT_URL`](otp-send-callout.md) set, each code is first posted to your endpoint; the log
line, outbox entry and answer appear only when that call succeeds, and a failed call is the
`server_error` below.

## Errors

Errors are HTTP 400 (an unknown tenant is the exception: its body has only `error` and
`error_description`) with `error`, `error_description`, `error_codes`, `timestamp`, `trace_id`,
`correlation_id` (the request's `client-request-id`) and, where listed, `suberror`.

As in Entra, `error_description` ends with the lines `Trace ID: <trace_id>`, `Correlation ID:
<correlation_id>` and `Timestamp: <timestamp>` (each after a CRLF), and `timestamp` reads
`YYYY-MM-DD HH:MM:SSZ`. The same envelope is used by every `/token` grant and by device-code polling; the `/devicecode` endpoint's own errors carry the suffix too but no `x-ms-request-id` header (only the native routes and `/token` have that hook). The
native routes and `/token` set the response header `x-ms-request-id` (equal to `trace_id`) and echo a
`client-request-id` request header made of 1 to 256 printable characters without spaces. Authorize redirect
errors, the unknown-tenant body and the hosted pages are unchanged.

| Situation | `error` | `error_codes` | Notes |
|---|---|---|---|
| Missing parameter | `invalid_request` | 900144 | not `client_id` (below) |
| Empty or malformed `client_id` | `invalid_request` | 90100 | |
| Unknown client (a GUID) | `unauthorized_client` | 700016 | |
| Confidential client | `invalid_client` | 700016 | `suberror: nativeauthapi_disabled` |
| Unsupported `challenge_type` value | `invalid_request` | 90100 | reported before the missing `redirect` |
| No `redirect` in `challenge_type` | `invalid_request` | 901007 | |
| Unknown user | `user_not_found` | 50034 | no continuation token |
| Bad, tampered or other-client token | `invalid_grant` | 55200 | at sign-in `/challenge` and `/token`, sign-up `/challenge`; `invalid_request` at sign-up `/continue` and every reset endpoint |
| Expired token | `expired_token` | 552003 | |
| Token used at the wrong endpoint or step | `invalid_request` | 90100 | |
| Wrong password | `invalid_grant` | 50126 | the token can be retried |
| Address already taken (sign-up) | `user_already_exists` | 1003037 | also when the address was taken between start and the end (a replayed code is `invalid_oob_value`) |
| Invalid address (sign-up) | `invalid_request` | 90100 | |
| Password required (sign-up) | `credential_required` | 55103 | carries `continuation_token` |
| Attributes required (sign-up) | `attributes_required` | 55106 | carries `continuation_token` and `required_attributes` |
| Invalid attributes | `invalid_grant` | 55107 | `suberror: attribute_validation_failed`, `invalid_attributes`, `continuation_token` (none at `start`) |
| `attributes` not a JSON object | `invalid_request` | 900144 | |
| Password too short / too long / too weak | `invalid_grant` | 399246 | `suberror: password_too_short`, `password_too_long` or `password_too_weak` |
| Grant not supported by `continue` | `invalid_grant` | 70003 | |
| Account without a password (reset `start`) | `invalid_request` | 500222 | |
| Reset not enabled (reset `start`) | `invalid_request` | 90100 | |
| MFA required (password step) | `invalid_grant` | 50076 | `suberror: mfa_required`, carries `continuation_token` (provisional code and text) |
| MFA required, client cannot do it inline (password step) | `invalid_grant` | 50076 | no `suberror`; web fallback (provisional) |
| Unsupported `capabilities` value | `invalid_request` | 90100 | provisional |
| Unknown MFA method `id` | `invalid_request` | 90100 | provisional |
| Wrong code | `invalid_grant` | 50181 | `suberror: invalid_oob_value`; also an earlier code after a resend, and a code that was already used |
| Disabled account | `invalid_grant` | 50057 | checked after the credential; the browser flow answers it too, at the redemption of the authorization or device code |
| Invalid scope | `invalid_scope` | 70011 | |
| Code could not be sent | `server_error` | 1100001 | the previous code stays valid; text `AADSTS1100001: Non-retryable error has occurred.`, plus ` Custom extension error <code>.` when the [OnOtpSend callout](otp-send-callout.md) failed (provisional text and status) |
| Unknown tenant | `invalid_request` | none | body is only `error` and `error_description` |

Some codes and texts are provisional guesses at Entra's behaviour (the password codes, the 90100 uses, the
500222 text, the masking rule and `interval`); see the [spec](../specs/2026-12-05_40-external-id-native-auth.md).

## Official SDK

The emulator is tested with the Microsoft native authentication SDK for JavaScript:
`@azure/msal-browser` 4.x, entry point `@azure/msal-browser/custom-auth` (`CustomAuthPublicClientApplication`;
the repository installs it as the `@azure/msal-browser-v4` dev dependency, next to v3 used by the other tests).
`test/e2e/native-auth-sdk.e2e.ts` runs password sign-in, sign-up (code from the outbox, attributes) and password
reset in headless Chromium; `test/e2e/native-auth-flows.e2e.ts` adds e-mail OTP sign-in, MFA, the attributes step
and the native to browser `redirect` fallback. The minimal configuration that works:

```js
CustomAuthPublicClientApplication.create({
  auth: {
    clientId: '<public client id>',
    authority: 'https://localhost:<port>/<tenantId>',
    knownAuthorities: ['localhost:<port>'],
  },
  customAuth: {
    challengeTypes: ['password', 'oob', 'redirect'],
    authApiProxyUrl: 'https://localhost:<port>/<tenantId>', // required; same as the authority here
  },
});
```

- `authApiProxyUrl` is required by the SDK (against Entra it is a same-origin proxy for CORS). The emulator
  answers cross-origin calls, so it can be the authority itself.
- The SDK refuses to start a flow while an account is cached (`user_already_signed_in`): sign out first.
- The default sign-up flow collects `givenName` and `surname`; pass them as `attributes` or answer the
  attributes step.
- With a directory domain, an authority `https://<subdomain>.ciamlogin.com/` resolves (through hosts and trust)
  to `<subdomain>.onmicrosoft.com`, which the emulator accepts as the tenant segment.

## Not emulated

- Registering a strong authentication method (`registration_required`, `/register/v1.0/*`) and SMS as a second factor. `capabilities`, `/introspect` and `mfa_oob` are emulated only for e-mail MFA (see [multifactor authentication](mfa.md)).
- `redirect_reason` on a `redirect` answer, except for the MFA cases above.
- Password-reset-required at sign-in (50142).
- Native Authentication API V2; only V1 is emulated.
- The per-application "native authentication disabled" setting: with `NATIVE_AUTH=false` the routes do not
  exist, with it on every public client may use them. Only a confidential client answers
  `nativeauthapi_disabled`.

## Differences from Entra External ID

- No rate limits or attempt caps on passwords or codes.
- Password characters: any character that is not a letter or digit counts as a symbol, and Unicode is accepted
  everywhere. External ID allows Unicode only for users created through Graph or self-service sign-up
  ([password policy](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-password-ban-bad-combined-policy)); whether password reset allows it is not settled there, and the emulator accepts
  it too.
- Continuation tokens are not single-use and do not survive a restart.
- The account decides the method (a password user never falls back to a code); the client's list only
  limits what may be offered.
- Sign-in ignores `REQUIRE_PASSWORD`: a password is checked whenever the account has one. Sign-up asks for
  a password only when it is on and the app's flow is not `emailOtp`.
- A resend invalidates the earlier code through a small in-memory record per attempt (the newest code of up
  to 10,000 attempts, each kept 15 minutes). It is lost on a restart, like the tokens, and fails open: an
  attempt with no record (evicted or expired) accepts its code.
- E-mail codes are single-use: the `oob` step of sign-in, `mfa_oob`, and the `oob` steps of sign-up and reset
  consume the code, and a replay is `invalid_oob_value`, also when the record was lost (a consumed attempt is
  marked in the same record and accepts no code until a resend). The `submit` step of reset can be replayed
  until its token expires (it applies the password again); the code steps cannot. The one gap is the fail-open
  eviction above: if a consumed record is evicted (more than 10,000 attempts within the token lifetime), its
  code is accepted again until the token expires.
- The code is consumed before the token is issued (and, in sign-up, before the attribute-collection callouts), to
  block a concurrent replay. If a callout then fails the request, the code is spent: retrying with it is
  `invalid_oob_value`, and `/challenge` sends a fresh code.
- `required_attributes` has no `options.regex`; `username` on the `continuation_token` grant is ignored.
- A password reset is applied at `submit`, and `poll_completion` is immediately `succeeded`.

Spec: [`specs/2026-12-05_40-external-id-native-auth.md`](../specs/2026-12-05_40-external-id-native-auth.md).
