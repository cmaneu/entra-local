# Feature #40 — OnTokenIssuanceStart callout (`TOKEN_ISSUANCE_CALLOUT_URL`)

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "OnTokenIssuanceStart callout" in [roadmap](roadmap.md).
- **Dependencies:** [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) (shared custom-extension caller),
  [#5](roadmap.md) (token service), [#15](2026-06-24_15-device-code-flow.md), [native authentication](2026-12-05_40-external-id-native-auth.md).
- **Status:** ✅ Implemented (opt-in, default off).

> Entra can call a REST endpoint (a custom claims provider, the `OnTokenIssuanceStart` custom authentication
> extension) each time it issues a token and add the claims the endpoint returns. This feature emulates that call for
> delegated tokens, so a claims provider can be developed against the emulator. User documentation:
> [`docs/token-issuance-callout.md`](../docs/token-issuance-callout.md).

---

## Goal / outcome

With `TOKEN_ISSUANCE_CALLOUT_URL` set, each delegated token response posts the documented payload to the endpoint,
adds the returned claims to the ID and access token, and when the call fails no token is issued. With the URL unset
nothing changes.

## Scope

### In scope

- Config `tokenIssuanceCallout.{url,resource,timeoutMs,maxRetries,appIds}` / env `TOKEN_ISSUANCE_CALLOUT_URL`,
  `_RESOURCE`, `_TIMEOUT_MS`, `_MAX_RETRIES`, `_APP_IDS`; same rules as the OTP callout (URL absolute `http:`/`https:`,
  resource required with the URL, timeout 200-2000, retries 0-1); `appIds` limits the callout to listed client apps
  (case-insensitive; empty means every app).
- `src/identity/tokenIssuanceCallout.ts` (payload, response checks, claim merge) on the shared caller
  `src/identity/customExtension.ts` (app-only v2 bearer token from the authentication-events service principal,
  POST with per-attempt timeout and retries, the 1003xxx error map, logging that never prints the token, the
  `Authorization` header or the URL query).
- The callout runs once per token response for: authorization code and device code grants on `/token`, and the native
  `password`, `oob` and `continuation_token` grants. It does **not** run for `refresh_token` (what Entra does there is
  unverified) or client credentials.
- Request: `type` `microsoft.graph.authenticationEvent.tokenIssuanceStart`, `source`, `data` with
  `@odata.type` `microsoft.graph.onTokenIssuanceStartCalloutData`, `tenantId`, listener and extension ids (derived
  from the tenant id), `authenticationContext` (`correlationId`, `client.{ip,locale,market}`, `protocol` `OAUTH2.0`,
  client and resource service principals, `user`). For Microsoft Graph the resource is Graph's own application id
  `00000003-0000-0000-c000-000000000000`.
- Response: HTTP 200, `application/json`, one `...tokenIssuanceStart.provideClaimsForToken` action with `claims`
  (required; string or string-array values; every key and value together at most 3 KB; non-empty names). Action type
  compared case-insensitively, a leading `#` accepted.
- Returned claims go into both the ID token and the access token of the response, under the names the receiver used,
  after the optional claims (a returned claim replaces an optional claim of the same name). A claim in Entra's JWT
  restricted claim set (plus the `xms_` and `extn.` prefixes), compared case-insensitively, is dropped with a warning
  (`PROTECTED_CLAIMS`); `name`, `given_name`, `family_name` and `extension_*` are not restricted.

### Out of scope

- Claims mapping policies (every non-protected returned claim is emitted), `behaviorOnError`, listener and
  application conditions, https-only and domain-match checks, `apiSchemaVersion`.
- Client credentials and refresh tokens; the request locale (`client.locale` and `client.market` are `en-us`).

## Failures

Error codes are those of the OTP callout (1003002, 1003006, 1003009, 1003003, 1003010, 1003012, 1003005, 1003027,
1003016, 1003001) plus 1003007 (no `claims`), 1003025 (claims over 3 KB) and 1003026 (empty claim name). A value that
is not a string or string array, or a non-object `claims`, is 1003003. Retries: timeout, connection error and 5xx; a
bad 200 body is never retried.

On final failure the token request answers HTTP 400 `server_error`, `error_codes [1100001]`, description
`AADSTS1100001: Non-retryable error has occurred. Custom extension error <code>.` (**provisional**). The code being
redeemed is already used, so the client signs in again.

## Acceptance criteria

1. With the URL unset, no call is made and tokens carry no extra claims.
2. A start-up without `TOKEN_ISSUANCE_CALLOUT_RESOURCE`, with a non-http URL, a timeout outside 200-2000 or retries
   outside 0-1 fails naming the key; an empty URL is unset; `appIds` is split on commas.
3. An authorization code redemption posts the reference payload (bearer token with `aud` = the resource app,
   `azp` = `99045fe1-7639-4a75-9d4a-577b6ca3810f`) and the returned claims appear in the ID and access token; an
   OIDC-only request describes the resource as Microsoft Graph.
4. A protected claim in the answer is dropped; a claim named like an `extension_*` optional claim replaces it.
5. A client app not in `appIds` makes no call; a listed one (any case) does.
6. A 5xx is retried once and then fails the request with `server_error` / 1100001 and the inner code; a malformed
   answer fails it without a retry; an unregistered resource makes no request (1003016).
7. Device-code polling and native `password`/`oob` grants call the receiver and carry the claims; a failed call fails
   the poll or grant.
8. `refresh_token` and `client_credentials` do not call the receiver (a refreshed token has no callout claims).
9. Logs never contain the token, the `Authorization` header or the URL query.

## Tests

- Unit: `test/unit/token-issuance-callout.test.ts` (payload, response interpretation, claim merge and restricted set,
  caller, logging), `test/unit/token-issuance-config.test.ts`.
- Integration: `test/integration/token-issuance-callout.test.ts` (authorization code, device code, native, refresh and
  client credentials exclusions, `appIds`, failures).

## Provisional

The failure answer and its HTTP status, which failures Entra retries, and the fields of `user` for users created in
the emulator (`companyName`, `onPremises*`, `preferredLanguage` are not sent).
