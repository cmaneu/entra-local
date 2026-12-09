# Feature #40 — OnOtpSend callout (`OTP_SEND_CALLOUT_URL`)

- **Roadmap ref:** Iteration 5 — External ID parity & tooling.
- **Dependencies:** [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) / [password reset](2026-12-05_40-external-id-password-reset.md) (hosted
  flows), [native authentication](2026-12-05_40-external-id-native-auth.md) (native flows and the code-delivery seam), [#5](roadmap.md) (token
  service).
- **Status:** ✅ Complete (opt-in, default off).

> Entra External ID can call a REST endpoint each time it would e-mail a one-time code (the `OnOtpSend`
> custom authentication extension). This feature emulates that call so a service that sends the e-mail itself
> can be developed against the emulator. User documentation: [`docs/otp-send-callout.md`](../docs/otp-send-callout.md).

---

## Goal / outcome

When `OTP_SEND_CALLOUT_URL` is set, every e-mail one-time code is posted to that endpoint as Entra does, and
when the call fails no code is issued. With the URL unset nothing changes.

## Scope

### In scope

- Config `otpSendCallout.{url,resource,timeoutMs,maxRetries}` / env `OTP_SEND_CALLOUT_URL`,
  `OTP_SEND_CALLOUT_RESOURCE`, `OTP_SEND_CALLOUT_TIMEOUT_MS`, `OTP_SEND_CALLOUT_MAX_RETRIES`.
- A `CodeSender` (`src/identity/otpCallout.ts`) installed by `app.ts` when the URL is set: resolve the resource
  app, mint an app-only v2 token as the authentication-events service principal
  (`TokenService.mintCustomExtensionToken`), build the documented payload, POST with a per-attempt timeout and
  up to `maxRetries` retries, accept only a 200 JSON answer with one `continueWithDefaultBehavior` action.
- `CodeDeliveryRequest.clientIp`, `CodeDeliveryResult.errorCode` (additive); hosted and native callers pass the
  client IP and correlation id.
- Native failure answer `server_error` / `1100001` with the inner extension code.

### Out of scope

- `behaviorOnError` fallback to Microsoft's own e-mail, listener and application conditions, https-only and
  domain-match checks, `aio`/`uti` token claims.
- A real e-mail transport.

## Contract

### Config

| Env | Config file | Default | Rule |
|---|---|---|---|
| `OTP_SEND_CALLOUT_URL` | `otpSendCallout.url` | unset (off) | absolute `http:`/`https:` URL; empty string = unset |
| `OTP_SEND_CALLOUT_RESOURCE` | `otpSendCallout.resource` | unset | required with the URL (error names `OTP_SEND_CALLOUT_RESOURCE`); app id GUID or app id URI; ignored without the URL |
| `OTP_SEND_CALLOUT_TIMEOUT_MS` | `otpSendCallout.timeoutMs` | 2000 | integer 200-2000 |
| `OTP_SEND_CALLOUT_MAX_RETRIES` | `otpSendCallout.maxRetries` | 1 | integer 0-1 |

### Token

App-only v2: `iss` = the configured issuer, `aud` = the resource app's GUID, `azp` = `appid` =
`99045fe1-7639-4a75-9d4a-577b6ca3810f`, `sub` = `oid` = a deterministic GUID for that service principal,
`tid`, `ver` `2.0`, `iat`/`nbf`/`exp`; no `roles`, `scp`, `idtyp`. One token per code, shared by the retries,
never logged.

### Payload

`type` `microsoft.graph.authenticationEvent.emailOtpSend`, `data.@odata.type`
`microsoft.graph.onOtpSendCalloutData`, `otpContext`, `tenantId`, listener and extension ids (derived from the
tenant id), `authenticationContext` (`correlationId`, `client.{ip,locale,market}`, `protocol` `OAUTH2.0`,
`requestType`, client and resource service principals). Field sources are in the user documentation.
`requestType` is `signUp` (documented), `signIn` and `passwordReset` (**provisional**).

### Response and failures

Success is HTTP 200, `application/json`, exactly one action of type
`microsoft.graph.OtpSend.continueWithDefaultBehavior` (leading `#` and case ignored). Failures map to Entra's
extension error codes: 1003002 status, 1003006 content type, 1003009 empty, 1003003 not JSON, 1003010 action
count, 1003012 action type, 1003005 timeout, 1003027 connection, 1003016 resource not found (no request),
1003001 anything else. Retried: timeout, connection error, 5xx. Final: everything else (a 200 with a bad body
is never retried, it would repeat the e-mail).

| Surface | On final failure |
|---|---|
| Native `challenge` | 400 `server_error`, `error_codes [1100001]`, `AADSTS1100001: Non-retryable error has occurred. Custom extension error <code>.` (**P**: text and status); earlier code stays valid |
| Hosted | the unchanged 400 page "We could not send the verification code. Please try again." |

On success the code is logged, kept in the outbox and shown on the hosted page; on failure it is nowhere.

### Logging

No token, `Authorization` header or URL query is logged; the target is origin + path. One line per failed
attempt (warn), one per final failure (error), one per success (info), and a start-up line (plus a warning when
the resource is not registered).

## Acceptance criteria

1. With the URL unset the receiver is never called and behaviour is unchanged.
2. `OTP_SEND_CALLOUT_URL` without `OTP_SEND_CALLOUT_RESOURCE`, a non-http URL, a timeout outside 200-2000 or
   retries outside 0-1 abort start-up naming the key; an empty URL is unset.
3. Native sign-up, sign-in (code), password reset and hosted sign-up and reset each post one request with the
   documented headers and payload; the payload code equals the outbox code and, on the hosted page, the page code.
4. The token verifies against the emulator's JWKS with `iss` = the issuer (also an `ISSUER` override), `aud` = the
   resource app GUID (also when configured as an app id URI), `azp` = `appid` = the events app id.
5. `Accept-Language: en-GB,en;q=0.9` sends `en-gb`; no header sends `en-us`; a GUID `client-request-id` is the
   `correlationId`.
6. A timeout or 5xx is retried once (configurable) and a later 200 delivers; two failures, a 4xx, a non-200
   status or an invalid 200 body issue no code (native `server_error` 1100001 with the inner code; hosted error
   page); a 4xx and an invalid 200 are not retried; an unknown resource makes no request.
7. A failed resend leaves the earlier code valid.
8. Logs never contain the token, the `Authorization` header or the URL query.

## Tests

- Unit: `test/unit/otp-callout.test.ts` (payload, response table, sender loop, logging), `test/unit/config.test.ts`,
  `test/unit/tokens-service.test.ts` (`mintCustomExtensionToken`), `test/unit/native-auth.test.ts`
  (`codeSendFailed`).
- Integration: `test/integration/otp-send-callout.test.ts` (a real `node:http` receiver); the existing native
  failure tests assert `[1100001]`.
- E2E: `test/e2e/self-service-signup.e2e.ts` runs the real-MSAL hosted sign-up with the callout on and types the
  code from the receiver's captured payload.

## Provisional (**P**)

`requestType` `signIn` / `passwordReset`; the native failure text and HTTP status; which failures Entra retries.
Replace from a golden fixture captured against a real tenant.
