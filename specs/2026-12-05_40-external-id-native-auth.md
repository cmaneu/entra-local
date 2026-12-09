# Feature #40 — Native authentication (`NATIVE_AUTH`)

- **Roadmap ref:** Iteration 5 (External ID parity).
- **Dependencies:** #6 (authorize/token), #7 (refresh), [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) and
  [password reset](2026-12-05_40-external-id-password-reset.md) (code delivery seam), [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md)
  (identities, sign-in by user name).
- **Status:** Done for sign-in, sign-up and password reset (opt-in flag, default off), with the fidelity pass of
  2026-12 (error contract, request-id headers, per-endpoint token errors, resend invalidates the earlier code,
  shared password policy). The OTP callout is specified in [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md).

---

## Goal / outcome

Microsoft Entra External ID offers a *native authentication* API: a client collects the user name,
password or one-time code in its own UI and talks to `initiate`, `challenge` and `token` directly
instead of redirecting to a hosted page. This feature lets such a client sign in, sign up and reset a
password against Entra Local: tokens are issued exactly as in the hosted flow (same claims, same refresh
tokens). Sign-up and reset end with `grant_type=continuation_token`, which signs the user straight in.

## Flag and scope

- New config: env `NATIVE_AUTH` / file key `nativeAuth`, boolean, **default `false`**.
- **Flag off:** `POST /{tenant}/oauth2/v2.0/initiate` and `/challenge`, the five
  `/{tenant}/resetpassword/v1.0/*` and the three `/{tenant}/signup/v1.0/*` routes answer the JSON `404`;
  `grant_type=password`, `oob` and `continuation_token` on `/token` answer `unsupported_grant_type`.
  The additive changes visible with the flag off are `GET /admin/api/outbox` (empty until a hosted flow
  sends a code) and that `GET`s under `/{tenant}/signup/...` and `/{tenant}/resetpassword/...` answer the
  JSON `404` instead of the SPA shell (the two segments are reserved API paths, like `oauth2`).
- All ten native routes are registered whenever the flag is on. Two more settings only change what
  `start` answers:
  - **Sign-up** needs `NATIVE_AUTH` and `SELF_SERVICE_SIGNUP`; otherwise `signup/start` answers
    `{ "challenge_type": "redirect" }`.
  - **Password reset** needs `NATIVE_AUTH`, `PASSWORD_RESET` and `REQUIRE_PASSWORD` (the hosted rule,
    `isPasswordResetEnabled`); otherwise `resetpassword/start` answers `invalid_request` 90100 (no redirect).
- Native sign-in ignores `REQUIRE_PASSWORD`: a password is checked whenever the account has one.
  Native sign-up asks for a password (`credential_required`) only when `REQUIRE_PASSWORD` is on and the app's
  user flow is not `emailOtp` (those accounts never use a password; see `signUpCollectsPassword`).
- Every public application may use it; confidential clients are refused.

## Endpoints

All are `POST` with a form (or JSON) body under `/{tenant}/oauth2/v2.0/`; discovery does not advertise
them. `client_id` selects the application; a `client_secret` sent by a public client is ignored.

| Endpoint | Purpose |
|---|---|
| `initiate` | Resolve the account (`username`) and pick the method (`challenge_type` is the list the client supports). |
| `challenge` | Start the method for a `continuation_token`: nothing for a password, send a code for `oob`. `challenge_type` is optional here (the list from `initiate` travels in the token). Calling it again with the newest token is a resend, which invalidates the earlier code. |
| `token` | `grant_type=password` (`continuation_token`, `password`, `scope`), `grant_type=oob` (`continuation_token`, `oob`, `scope`) and `grant_type=continuation_token` (`continuation_token`, `scope`; `username` is ignored); `refresh_token` works as in #7. |

Sign-up lives under `/{tenant}/signup/v1.0/` (`start`, `challenge`, `continue`) and password reset under
`/{tenant}/resetpassword/v1.0/` (`start`, `challenge`, `continue`, `submit`, `poll_completion`).

## Method rule

The account decides; the client's `challenge_type` list only gates.

- User with a password: `password`, or `redirect` when the client did not offer `password`.
- User without a password: `oob`, or `redirect` when the client did not offer `oob` or the account has
  no delivery address.
- The list may hold only `password`, `oob` and `redirect` (an unsupported value is `invalid_request` 90100,
  checked first) and must include `redirect` (`invalid_request` 901007 otherwise). `initiate` and the sign-up and
  reset endpoints require it (900144 when missing); sign-in `challenge` takes it as optional and falls back to
  the list `initiate` stored in the token.
- Delivery address: `mail`, else an `emailAddress` identity, else a user principal name containing `@`.
- The user is found by sign-in name (UPN, then identities, case-insensitively), then by e-mail.

A user with a password never falls back to a code, which matches External ID.

## Sign-up

- `start` (`client_id`, `username`, `challenge_type`, optional `password` and `attributes`): the address
  is trimmed and lower-cased and must look like an e-mail address (`a@b.dev`; `a@b` is refused); an address
  held by a user (UPN or `mail`) or by any sign-in identity is `user_already_exists`. An early password
  (shared password policy checked) and early attributes (validated) are carried in the token. It answers `redirect`
  when sign-up is off, `oob` is not offered, or the sign-up collects a password (`REQUIRE_PASSWORD` on, app not in an
  `emailOtp` flow) and `password` is not offered. For an `emailOtp` app a `password` sent at `start` is ignored,
  not policy-checked and not stored (**provisional**: real Entra may answer an error instead).
- `challenge` sends the 8-digit code to the address (`requestType: signUp`); calling it again with the newest
  token is a resend. At the `password_required` step it answers `{ "challenge_type": "password" }`.
- `continue` takes `grant_type=oob` (the code), `password` or `attributes`. Each call either advances or
  answers the next need as an error that carries a fresh `continuation_token`: `credential_required` (no
  password yet while the sign-up collects one), then `attributes_required` (with `required_attributes`).
  Once the code is verified, a password is held (when required) and every flow attribute is present, the user
  is created and `continue` answers `{ continuation_token }` (a `completed` token).
- A client may send the password straight to `continue` with the `credential_required` token (it does not
  have to call `challenge`); Microsoft's order through `challenge` also works.
- The final step checks for an existing user first (and maps a UNIQUE violation), so an address taken between
  `start` and the end is `user_already_exists` and creates nothing. The e-mail code is single-use: it is consumed
  when `continue` accepts it, so replaying the code is `invalid_grant` / `invalid_oob_value` (50181), also when the
  in-memory record of the attempt was lost. The same holds for the `oob` step of reset, the sign-in `oob` grant and
  `mfa_oob`; the `submit` step of reset can still be replayed until its token expires.
- The password is never put in a token: a token carries its scrypt hash (`passwordHash`), sealed inside the
  AES-GCM token, and the account is created with that hash. The admin API does not accept a `passwordHash`.

### Attributes, wire names and the default flow

- The attributes come from the user flow of the calling app (CIAM directory model). An app in no flow uses a **default flow**:
  `givenName` and `surname` required, display name "given surname".
- `attributes` is a JSON object string. Built-in attributes (`givenName`, `surname`, `displayName`) travel
  by name (matched case-insensitively) and custom attributes by wire name
  `extension_<extensionAppId without dashes>_<Name>` (prefix matched case-insensitively). `required_attributes`
  entries use the same names: `{ "name", "type", "required": true }` with `type` `string`, `boolean` or `int`
  (**P**), in flow order, without `options`.
- Values are coerced by the declared type: a string must be a string; a boolean may be `true`, `false`, or
  `"true"` / `"false"` in any case; an int64 may be a JSON integer or an integer string within int64 range. An
  unknown name or a name the flow does not collect (built-in, unprefixed or foreign-prefixed) is ignored; a
  wrong-typed value of a collected attribute is invalid (`attribute_validation_failed`, names are wire names). An
  empty string, and a boolean that is not `true`,
  count as missing.

## Password reset

- `start` (`client_id`, `username`, `challenge_type`): the account is found like sign-in does (sign-in name,
  then e-mail). In order: reset off is `invalid_request` 90100 (no redirect); an unknown or disabled account is
  `user_not_found`; an account without a password is `invalid_request` 500222; then it answers `redirect` when
  the account has no delivery address or `oob` is not offered.
- `challenge` sends the 8-digit code (`requestType: passwordReset`); calling it again is a resend.
- `continue` (`grant_type=oob`, `oob`) verifies the code and answers `{ continuation_token, expires_in: 600 }`;
  that token lives 600 seconds. `submit` (`new_password`) checks the shared password policy and the account,
  sets the password and answers `{ continuation_token, poll_interval: 2 }`.
  `poll_completion` answers `{ status: "succeeded", continuation_token }`; that token (and the grant that
  takes it) signs the user in.
- The change is applied at `submit`; a replayed `submit` applies it again.

## Continuation token

Stateless: an AES-256-GCM sealed snapshot `{ flow, step, clientId, flowId, codeHash?, exp }` plus the flow's data
(`userId` and the `challengeTypes` list for sign-in; `userId` for reset; `email`, `passwordHash`, `attributes`
and, once created, `userId` for sign-up) under a per-process key. It is bound to the client it was issued to, valid for 15 minutes, and every issued
token gets a fresh 15 minutes. It is **reusable until it expires** (a client retries the same token
after a wrong password or code) and does not survive a restart. Flows and steps:

| Flow | Steps |
|---|---|
| sign-in | `initiated` (from `initiate`), `password` and `oob` (from `challenge`); `/token` requires the step that matches its grant |
| sign-up | `started`, `oob`, `password_required`, `attributes_required`, `completed` |
| reset | `started`, `oob`, `verified`, `submitted`, `completed` |

A token of one flow, or at another step, is `wrongStep` (`invalid_request` 90100, **P**) at an endpoint that does
not take it. An unreadable, tampered or other-client token is `invalid_grant` 55200 at sign-in and sign-up
`challenge`, and `invalid_request` 55200 at sign-up `continue` and every reset endpoint; an expired one is
`expired_token` 552003. The one-time code hash is bound to the flow and to the user id (sign-in, reset) or the
e-mail address (sign-up). There is no separate code expiry: a code lives as long as its token (the reset
`verified` token lives 600 s). The `completed` token, the `verified` token and the poll token stay reusable until
they expire.

**Resend record.** `flowId` is a random id minted at `initiate`, `signup/start` and `resetpassword/start` and
carried by every token of that attempt. A bounded in-memory map (`nativeAuth/latestCode.ts`) keeps the hash of the
newest code per `flowId`, written after a successful delivery at each oob `challenge`; the oob checks accept a
code only when it matches the token and is the newest of its flow. A failed delivery leaves the previous code
valid; wrong attempts and a successful check do not change the record. A record lives as long as the tokens it
governs (15 minutes), the map holds at most 10,000 flows (the oldest are dropped first, no timers), and a flow
with no record (evicted, expired, or after a restart that also killed its tokens) accepts its code.

## Code delivery and outbox

Every one-time code (native sign-in, hosted sign-up and password reset) goes through the async
`CodeDelivery` seam (`src/identity/codeDelivery.ts`). The default sender delivers nothing: it logs
`[simulated e-mail] verification code for <to>: <code> (<requestType>, client <clientId>)` and keeps the
code in an in-memory outbox (last 100, never persisted), read at `GET /admin/api/outbox[?to=]`
(newest first; `to` is a case-insensitive exact match). A sender that reports `delivered: false` makes
the flow fail and records nothing. The native code is 8 digits.

## Contract

Every error (except an unknown tenant, whose body is only `{ error, error_description }`) is HTTP 400
`{ error, error_description, error_codes: [n], timestamp, trace_id, correlation_id }` (plus `suberror` where
listed). `correlation_id` echoes `client-request-id`. The envelope is the shared one of `oauthErrors.ts` (every
`/token` grant and device-code polling use it too): `error_description` ends with `\r\nTrace ID: <trace_id>\r\nCorrelation ID:
<correlation_id>\r\nTimestamp: <timestamp>`, and `timestamp` reads `YYYY-MM-DD HH:MM:SSZ` (space, no fraction),
as in Microsoft's documented error responses (Native Authentication API V1 reference; auth code flow, "Error
response"). The native routes and `/token` (not `/devicecode`, whose own errors carry the suffix but no such header) also answer with `x-ms-request-id` (equal to `trace_id`) and echo a
valid `client-request-id`. Authorize redirect errors, the unknown-tenant body, framework errors, userinfo and
the hosted pages keep their own bodies.
**P** marks a provisional value, to be replaced from golden fixtures captured against a real tenant.

| Endpoint / case | 200 | Errors |
|---|---|---|
| `initiate` | `{ continuation_token }` only, or `{ challenge_type: "redirect" }` | `invalid_request` 900144 for a missing parameter; `invalid_request` 90100 for an empty or malformed `client_id` (**P**); `unauthorized_client` 700016 for an unknown client; `invalid_client` 700016 with `suberror: nativeauthapi_disabled` for a confidential client (**P**: code and text); `invalid_request` 90100 for an unsupported `challenge_type` value, checked before `invalid_request` 901007 when the list lacks `redirect` (**P**: the 90100 case); `user_not_found` 50034 |
| `challenge` (password) | `{ challenge_type: "password", continuation_token }` | as above (`challenge_type` is optional here: the list from `initiate` applies), plus `invalid_grant` 55200 for a bad, tampered or other-client token; `expired_token` 552003; `invalid_request` 90100 for a token at the wrong endpoint (**P**); `invalid_grant` 50034 when the user is gone |
| `challenge` (oob) | `{ continuation_token, challenge_type: "oob", binding_method: "prompt", challenge_target_label, challenge_channel: "email", code_length: 8, interval: 300 }` (label masking and `interval` **P**) | same; `server_error` 1100001 when the code could not be sent (**P**) |
| `challenge` (redirect) | `{ challenge_type: "redirect" }` | same |
| `token` password | `{ token_type, expires_in, ext_expires_in, scope, access_token, id_token, refresh_token?, client_info }` | `invalid_grant` 50126 wrong password; 50057 disabled (checked after the credential); 50034 user gone; `invalid_request` 90100 wrong step (**P**); `invalid_scope` 70011; client and token errors (token errors are `invalid_grant` 55200 / `expired_token` 552003) |
| `token` oob | same | `invalid_grant` 50181 with `suberror: invalid_oob_value` (description **P**), also for a code replaced by a resend; 50057; others as above |
| `token` refresh | existing | existing |
| `token` continuation_token | token response as above | `invalid_request` 90100 for a token that is not a `completed` sign-up or reset (**P**); 70011; 50057; 50034; token errors; `username` is ignored; never `credential_required` |
| `signup/start` | `{ continuation_token }` or `{ challenge_type: "redirect" }` | 900144; client errors; `invalid_request` 90100 invalid address (**P**); `user_already_exists` 1003037 (**P**); `invalid_grant` 55107 with `suberror: attribute_validation_failed` and `invalid_attributes: [{ name }]` for a wrong-typed collected attribute (no token, **P**); `invalid_request` 900144 when `attributes` is not a JSON object (**P**); `invalid_grant` 399246 with `suberror: password_too_short`, `password_too_long` or `password_too_weak` (code and texts **P**) |
| `signup/challenge` | oob body (as for sign-in), or `{ challenge_type: "password", continuation_token }` at `password_required`, or `redirect` | `invalid_grant` 55200 and `expired_token` 552003 for token errors; 90100 wrong step (**P**); `server_error` 1100001 (**P**: text and status; the inner custom-extension code is in the text, see [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md)) |
| `signup/continue` | `{ continuation_token }` once the account exists | `credential_required` 55103 (text `Credential required.`, code **P**) + `continuation_token`; `attributes_required` 55106 (text `User attributes required`, **P**) + `continuation_token` + `required_attributes: [{ name, type, required: true }]`; `invalid_grant` 50181 `invalid_oob_value`; 55107 `attribute_validation_failed` + `invalid_attributes` + `continuation_token` (**P**); the three password suberrors; `user_already_exists`; `invalid_grant` 70003 for an unsupported grant (**P**); 900144 for a missing parameter; 90100; token errors are `invalid_request` 55200 / `expired_token` 552003 |
| `resetpassword/start` | `{ continuation_token }` or `redirect` | 900144; client errors; `invalid_request` 90100 when reset is not enabled (**P**: code and text; no redirect); `user_not_found` 50034 (also for a disabled account); `invalid_request` 500222 for an account without a password (**P**); `redirect` when the account has no delivery address or `oob` is not offered |
| `resetpassword/challenge` | oob body or `redirect` | `invalid_request` 55200 / `expired_token` 552003 for token errors; 90100; `invalid_grant` 50034 when the user is gone; `server_error` 1100001 (**P**) |
| `resetpassword/continue` | `{ continuation_token, expires_in: 600 }` (that token lives 600 s) | 50181 `invalid_oob_value`; 90100; `invalid_grant` 70003 for a grant other than `oob` (**P**); 900144; token errors as above |
| `resetpassword/submit` | `{ continuation_token, poll_interval: 2 }` | the three password suberrors; 50057 disabled; 50034 gone; 90100; 900144 |
| `resetpassword/poll_completion` | `{ status: "succeeded", continuation_token }` | 90100; 50034; token errors |

`challenge_target_label` masks the address (**P**): the local part keeps its first and last character (a local
part of up to two characters becomes its first character plus `***`); in the domain the top-level domain (after
the last dot) is kept, and in the part before it, counting only non-dot characters (dots stay), the first two are
kept and then the pattern mask, mask, keep repeats. `alice@contoso.com` becomes `a***e@co**o**.com`,
`otp.user@example.dev` becomes `o***r@ex**p**.dev`. `refresh_token` is returned only when the granted scopes
include `offline_access`. Other provisional values: no `error_uri`. For the sign-up and reset rows, every error
code and text marked **P** (`user_already_exists`, `attribute_validation_failed`, the password errors, the 90100
uses, the `required_attributes` and `invalid_attributes` entry shapes, the attribute `type` names, the
`interval` of 300) lives in `src/identity/nativeAuth/errors.ts` or a module constant marked `provisional`.

### Not emulated

`capabilities`, the `/introspect` endpoint, `mfa_oob`, `registration_required`, `redirect_reason`, password
reset required at sign-in (50142), Native Authentication API V2, and the per-application "native authentication
disabled" setting (with `NATIVE_AUTH=false` the routes do not exist; only a confidential client answers
`nativeauthapi_disabled`).

## Acceptance criteria

1. With the flag off, `initiate` and `challenge` are `404` JSON, the three grants are
   `unsupported_grant_type`, and `GET /admin/api/outbox` is `{ "value": [] }`.
2. Password sign-in: `initiate`, `challenge`, then `token` (`grant_type=password`) returns tokens verifiable
   against the JWKS (`iss`, `aud`, `scp`, `tid`, `preferred_username`), with `Cache-Control: no-store`; the
   refresh token redeems.
3. Wrong password is `50126` and the same token then works with the right one.
4. Code sign-in: `challenge` sends an 8-digit code recorded in the outbox (`signIn`, `native`, client id);
   a wrong code is `50181` / `invalid_oob_value`; the same token then works with the right code.
5. Resend: `challenge` with the oob-step token sends a new code; the newest token and code work, and the earlier
   code is `50181` / `invalid_oob_value` even with the token it was sent with (sign-in, sign-up and reset).
6. Sign-in by user name (`driver01` in any case) works through a `userName` identity.
7. Method rule: redirect cases for each combination of password, address and offered list.
8. Every error row above, with the full field set, the Trace ID / Correlation ID / Timestamp suffix equal to
   `trace_id`, `correlation_id` and `timestamp`, and `x-ms-request-id` equal to `trace_id`; `client-request-id`
   is echoed.
9. A tampered token, a token used by another client (`invalid_grant` or `invalid_request` 55200 per endpoint), an
   expired token (+16 minutes, `expired_token` 552003) and a wrong step (`invalid_request` 90100) are rejected.
10. Hosted sign-up and password reset put their page code in the outbox (`signUp` / `passwordReset`,
    `hosted`, 6 digits); the existing hosted tests pass unchanged apart from the new weak-password message
    (`Password must contain 3 of the following: ...`).
11. Sign-up, in the order a native web client follows: `start`, `challenge`, `continue` with the code
    (`credential_required`), `continue` with the password and that error's token (`attributes_required` with
    wire names), `continue` with the attributes (string-typed values), then `continuation_token` at `/token`
    returns JWKS-verifiable tokens; the user, its identity, custom attributes and password exist, and a later
    native sign-in works. Resend, retry after a wrong code / short password / invalid attributes, and the
    Microsoft order through `challenge` work.
12. Early `password` and `attributes` at `start` are validated at `start` and carried; an app in no flow
    uses the default flow; `REQUIRE_PASSWORD=false` skips `credential_required`; `SELF_SERVICE_SIGNUP=false` and
    a client that does not offer `oob` get `redirect`.
13. A replayed final step, a taken address, and an invalid address are `user_already_exists` / 90100 and create
    no user.
14. Password reset: `start`, `challenge`, `continue`, `submit`, `poll_completion`, then `continuation_token`
    signs in; the old password is `50126`, the new one works; resend, wrong-code retry, a too-short, too-long and
    too-weak password retry, the 600 s lifetime of the verified token, replays, a disabled or deleted user, and an
    account without a password (500222 at `start`) are covered.
15. Wrong steps and flows are `invalid_request` 90100, tampered, other-client and expired tokens are rejected on every endpoint,
    and with the flag off the ten routes are JSON `404`.

## Tests

`test/integration/native-auth.test.ts` (sign-in), `test/integration/native-auth-signup-reset.test.ts` (sign-up,
reset and the `continuation_token` grant), `test/unit/native-auth.test.ts`,
`test/unit/native-auth-signup.test.ts`, `test/unit/password-policy.test.ts`, `test/unit/config.test.ts`, `test/unit/oauth-helpers.test.ts`,
`test/unit/directory-ciam.test.ts`, `test/unit/self-service.test.ts`, `test/unit/pathmap.test.ts`,
`test/integration/host-routing.test.ts`, and the outbox assertions in
`test/integration/self-service-signup.test.ts` and `test/integration/password-reset.test.ts`. No e2e:
`@azure/msal-browser` has no native authentication.

## OnOtpSend hooks

Every native challenge and every hosted flow goes through `deliverCode` with `requestType` `signIn`,
`signUp` or `passwordReset`; a failure already maps to `codeSendFailed`. A sign-up has no user when its code
is sent, so the OnOtpSend callout may add an optional `userId` to `CodeDeliveryRequest`. Web clients that relay calls drop
`Accept-Language`, so a payload must tolerate a missing `client.locale`. Each resend is a new code and a new
callout; the native code has 8 digits, the hosted one 6.

## Known differences from External ID

- No rate limits or attempt caps on passwords or codes.
- Continuation tokens are not single-use, and are invalid after a restart.
- The method is decided by the account, not by the client's list.
- `REQUIRE_PASSWORD` is ignored by sign-in (sign-up asks for a password only when it is on).
- A resend invalidates the earlier code through a bounded in-memory record per attempt (see "Resend record"):
  fail-open past 10,000 attempts in 15 minutes, and lost on a restart like the tokens.
- The final steps of sign-up and reset are replayable until their token expires: a replayed sign-up answers
  `user_already_exists`, a replayed `submit` applies the password again, and `poll_completion` and the
  `continuation_token` grant can be repeated.
- Hosted sign-up does not collect the user flow's attributes or create identities; only native sign-up does.
- `required_attributes` carries no `options.regex`.
- Native sign-up accepts int64 attribute values only as safe integers (within +/-2^53-1, a canonical integer
  string or JSON integer); the directory file and `isValueOfType` accept the full int64 range as doubles.
- `username` on the `continuation_token` grant is ignored.
- A reset applies the password at `submit` (External ID applies it asynchronously); `poll_completion` is
  immediately `succeeded`.
- The outbox is unauthenticated, like the rest of the admin API (development only).
