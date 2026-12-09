# OnOtpSend callout (`OTP_SEND_CALLOUT_URL`)

Entra External ID can call a REST API each time it is about to e-mail a one-time code (the
`OnOtpSend` custom authentication extension), so that your own service sends the e-mail. Entra Local
emulates that call: when `OTP_SEND_CALLOUT_URL` is set, every e-mail one-time code is posted to your
endpoint exactly as the real service does, and when the call fails **no code is issued**.

With the URL unset nothing changes: codes are only logged and kept in the outbox.

> **Development only.** The token the emulator sends is signed with the emulator's own key, and the
> callout is a plain HTTP request to whatever URL you configure.

## What it covers

Every code the emulator generates for an e-mail address goes through the callout:

| Flow | `requestType` sent |
|---|---|
| Native authentication sign-in with an e-mail code | `signIn` (provisional) |
| Native authentication sign-up, hosted sign-up | `signUp` |
| Native authentication password reset, hosted password reset | `passwordReset` (provisional) |

A resend (calling `challenge` again, or "Resend code") is a new code and a new callout.

## Configuration

| Env var | Config file key | Default | Rule |
|---|---|---|---|
| `OTP_SEND_CALLOUT_URL` | `otpSendCallout.url` | unset (off) | Absolute `http:` or `https:` URL. An empty value counts as unset. |
| `OTP_SEND_CALLOUT_RESOURCE` | `otpSendCallout.resource` | unset | **Required with the URL.** The app id (GUID) or app id URI of the receiver's app registration in the emulator's directory. Ignored without the URL. |
| `OTP_SEND_CALLOUT_TIMEOUT_MS` | `otpSendCallout.timeoutMs` | `2000` | Integer 200-2000 (Entra's range). |
| `OTP_SEND_CALLOUT_MAX_RETRIES` | `otpSendCallout.maxRetries` | `1` | `0` or `1` (Entra's range). |

The resource app must exist in the emulator's directory (the default seed, the admin portal or a
`SEED_FILE`). It is resolved at send time, so it may be added after start-up. At start-up the emulator
logs one line with the target, resource, timeout and retries, and a warning when the resource matches no
registered application (every code then fails with `1003016` until it does).

```json
{
  "otpSendCallout": {
    "url": "http://localhost:5000/email/otp/callback",
    "resource": "api://otp-receiver",
    "timeoutMs": 2000,
    "maxRetries": 1
  }
}
```

An `https` receiver with a development certificate that Node does not trust fails with `1003027`; set
`NODE_EXTRA_CA_CERTS` to the certificate for the emulator process, or use the receiver's `http` endpoint.

## Request

`POST <url>` (the query string is kept), `Content-Type: application/json`,
`Authorization: Bearer <token>`. Redirects are not followed (a 3xx is a failure).

```json
{
  "type": "microsoft.graph.authenticationEvent.emailOtpSend",
  "source": "/tenants/{tenantId}/applications/{clientId}",
  "data": {
    "@odata.type": "microsoft.graph.onOtpSendCalloutData",
    "otpContext": { "identifier": "user@example.test", "onetimecode": "12345678" },
    "tenantId": "{tenantId}",
    "authenticationEventListenerId": "{guid}",
    "customAuthenticationExtensionId": "{guid}",
    "authenticationContext": {
      "correlationId": "{guid}",
      "client": { "ip": "127.0.0.1", "locale": "en-us", "market": "en-us" },
      "protocol": "OAUTH2.0",
      "requestType": "signUp",
      "clientServicePrincipal": { "id": "{guid}", "appId": "{clientId}", "appDisplayName": "{name}", "displayName": "{name}" },
      "resourceServicePrincipal": { "id": "{guid}", "appId": "{clientId}", "appDisplayName": "{name}", "displayName": "{name}" }
    }
  }
}
```

| Field | Source |
|---|---|
| `type`, `data.@odata.type`, `protocol` | Constants from Microsoft's OnOtpSend event reference. |
| `source` | The configured tenant id and the client (application) id of the request. |
| `otpContext.identifier` / `onetimecode` | The address the code goes to, and the code (8 digits native, 6 digits hosted). The code field is all lower case, as Microsoft's sample receiver and sample request read it (see below). |
| `tenantId` | The configured `TENANT_ID`. |
| `authenticationEventListenerId`, `customAuthenticationExtensionId` | Stable GUIDs derived from the tenant id (the emulator has no listeners or extensions). |
| `correlationId` | The request's `client-request-id` when it is a GUID, otherwise a new GUID. |
| `client.ip` | The caller's IP address as the server sees it (`127.0.0.1` when unknown). |
| `client.locale`, `client.market` | The first `Accept-Language` tag, lower-cased (`en-GB,en;q=0.9` becomes `en-gb`); `en-us` when the header is missing. Clients that relay calls often drop the header. |
| `requestType` | `signUp`, `signIn` or `passwordReset` (see above). |
| `clientServicePrincipal` | The client app: `appId` is its id, the names are its display name (its id when the app is gone), `id` is a stable GUID derived from tenant and app id. |
| `resourceServicePrincipal` | The same values as the client (no resource is known when a code is sent; Microsoft's own example repeats the app). |

## Token

The bearer token is an app-only v2 access token for the receiver, minted per code (shared by the retries)
and never logged:

| Claim | Value |
|---|---|
| `iss` | `ISSUER` when set (for example the CIAM form), otherwise the emulator's issuer |
| `aud` | The receiver's application (client) id, resolved from `OTP_SEND_CALLOUT_RESOURCE` |
| `azp`, `appid` | `99045fe1-7639-4a75-9d4a-577b6ca3810f`, the authentication-events service |
| `sub`, `oid` | A stable GUID for that service principal in the tenant |
| `tid` | The tenant id |
| `ver` | `2.0` |
| `iat`, `nbf`, `exp` | now, now, now + the access-token lifetime |

There is no `roles`, `scp` or `idtyp`, and the opaque `aio`, `rh`, `uti` and `azpacr` claims of real
tokens are not emitted. The header is RS256 with the active signing key's `kid`.

### Validating the token in a receiver

Validate it like any Entra-issued token (this is also what Microsoft's "Protect your REST API" guide asks):

1. **Signature:** fetch the keys from the emulator's discovery document,
   `<origin>/<tenant>/v2.0/.well-known/openid-configuration`, `jwks_uri`.
2. **Issuer:** `iss` equals the emulator's `ISSUER` (the discovery document's `issuer`).
3. **Audience:** `aud` equals the application (client) id of the resource app.
4. **Caller:** `azp` equals `99045fe1-7639-4a75-9d4a-577b6ca3810f`.
5. Lifetime (`exp`, `nbf`).

The receiver must be able to reach the emulator to fetch the keys.

The same token and the same checks apply to the [token issuance callout](token-issuance-callout.md), which also
lists the settings for receivers built on Microsoft's `Microsoft.Azure.WebJobs.Extensions.AuthenticationEvents`
library.

## Response

The receiver must answer **HTTP 200** with `Content-Type: application/json` and exactly one action:

```json
{
  "data": {
    "@odata.type": "microsoft.graph.OnOtpSendResponseData",
    "actions": [{ "@odata.type": "microsoft.graph.OtpSend.continueWithDefaultBehavior" }]
  }
}
```

The action type is compared case-insensitively and a leading `#` is accepted. `data.@odata.type` is not
checked. Anything else is a failure (the emulator is stricter than needed on purpose, so a receiver that
would fail in production fails locally).

## Timeout and retries

Each attempt has `OTP_SEND_CALLOUT_TIMEOUT_MS` for connecting, the answer's headers and its body. Up to
`OTP_SEND_CALLOUT_MAX_RETRIES` more attempts follow, with no delay.

- **Retried:** a timeout, a connection error (including a TLS error), an HTTP 5xx answer.
- **Final, not retried:** any other status (4xx, 3xx, or a 2xx other than 200), and a 200 with an invalid
  body (repeating a 200 would send a second e-mail). Microsoft does not document which failures it retries;
  this is an assumption.

## Failures and error mapping

The emulator reports Entra's custom-extension error codes (from the troubleshooting guide) in the log
and, for native authentication, in the error text:

| Code | Name | When |
|---|---|---|
| 1003001 | UnexpectedError | anything else (for example the token could not be minted) |
| 1003002 | InvalidHTTPStatus | the status is not 200 |
| 1003003 | InvalidResponseBody | the body is not JSON |
| 1003005 | TimedOut | an attempt exceeded the timeout |
| 1003006 | InvalidResponseContentType | the content type is not `application/json` |
| 1003009 | EmptyResponse | the body is empty |
| 1003010 | InvalidNumberOfActions | `data.actions` is not an array of exactly one |
| 1003012 | InvalidActionType | the action is not `continueWithDefaultBehavior` |
| 1003016 | ResourceServicePrincipalNotFound | the resource matches no registered app (no request is made) |
| 1003027 | ConnectionError | the connection failed |

When the call fails (after the retries), **no code is issued**: nothing is logged as a simulated e-mail,
nothing goes to the outbox, and a hosted page does not show a code. A failed resend leaves the earlier
code valid.

| Surface | Answer |
|---|---|
| Native `challenge` (sign-in, sign-up, password reset, also a resend) | HTTP 400 `server_error`, `error_codes` `[1100001]`, description `AADSTS1100001: Non-retryable error has occurred. Custom extension error <code>.` (the inner 1003xxx code) |
| Hosted sign-up and password reset | The unchanged HTTP 400 error page "We could not send the verification code. Please try again." |

On success the code is still logged (`[simulated e-mail] verification code for ...`), kept in the outbox
and shown on the hosted page, so tests can read it either way.

## Logging

The token, the `Authorization` header and the URL query string are never logged; the target appears as
origin and path only.

- Each failed attempt (warning): `OTP send callout attempt 1/2 to <origin+path> failed: <name> (<code>) after <n> ms`,
  followed by `HTTP <status>` and the first 200 characters of the body for status and body problems.
- A final failure (error): `OTP send callout failed after <n> attempt(s): no <requestType> code was sent to <address> (client <clientId>). Last error: ...`
- A success (info): `OTP send callout accepted the <requestType> code for <address> (HTTP 200, <n> ms)`.

Codes, as today, appear in the simulated e-mail log line and the outbox only when the call succeeded.

## Provisional values

Microsoft documents only `requestType: "signUp"`. These are guesses to be confirmed against a real tenant:

- The code field name. Microsoft's reference page writes `otpContext.oneTimeCode`, but Microsoft's sample
  receiver (`microsoft/authentication-events-function`, `Functions/OnOtpSend/CustomEmailSendGrid.cs`) reads
  `jsonPayload["data"]["otpContext"]["onetimecode"]` and its sample request (`HttpRequests/OnEmailOtpSend.json`)
  sends `onetimecode` (that sample also writes `requestType` as `SignIn`). The emulator sends `onetimecode`,
  the form the working sample code needs. Read `onetimecode`, not `oneTimeCode` (provisional, to be confirmed
  against a real tenant).

- `requestType` `signIn` and `passwordReset` for the other flows.
- The native failure answer: `server_error` / `1100001` with the text above and HTTP 400 (the shape was seen
  from a real tenant whose receiver failed, but the exact text and status are not captured).
- Which failures Entra retries.

## Differences from Entra

- `http` receivers are allowed (Entra requires `https`).
- No listener or application conditions, and no `behaviorOnError` fallback to Microsoft's own e-mail: a
  failure always means no code.
- The target URL is not matched against the resource's domain.
- No `aio`, `rh`, `uti` or `azpacr` token claims.

Spec: [`specs/2026-12-06_40-external-id-otp-send-callout.md`](../specs/2026-12-06_40-external-id-otp-send-callout.md).
