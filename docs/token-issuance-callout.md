# OnTokenIssuanceStart callout (`TOKEN_ISSUANCE_CALLOUT_URL`)

Entra External ID and Entra ID can call a REST API each time they issue a token (the `OnTokenIssuanceStart`
custom authentication extension, also called a custom claims provider) and add the claims the API returns to
the token. Entra Local emulates that call: when `TOKEN_ISSUANCE_CALLOUT_URL` is set, delegated tokens go
through your endpoint the way the real service does, and when the call fails **no token is issued**.

With the URL unset nothing changes: no call is made and tokens carry no extra claims.

> **Development only.** The token the emulator sends is signed with the emulator's own key, and the callout
> is a plain HTTP request to whatever URL you configure.

Contract: [OnTokenIssuanceStart event reference](https://learn.microsoft.com/en-us/entra/identity-platform/custom-claims-provider-reference).
The caller (bearer token, timeout, retries, error codes, logging) is shared with the
[OTP send callout](otp-send-callout.md); the sections on the token, validating it, timeouts, retries and
logging there apply here too.

## What it covers

| Grant | Calls the receiver |
|---|---|
| Authorization code (`/token`) | yes |
| Device code (`/token`) | yes |
| Native authentication `password`, `oob` and `continuation_token` grants | yes |
| Refresh token | **no** |
| Client credentials (app-only) | **no** |

One call is made per token response, and its claims go into the access token and the ID token (when one is
issued) of that response.

A refresh does not call the receiver, so a refreshed access token and ID token do **not** carry the claims.
What Entra does on a refresh is unverified; treat this as a known difference. Client credentials tokens have
no user, so there is nothing to call about.

## Configuration

| Env var | Config file key | Default | Rule |
|---|---|---|---|
| `TOKEN_ISSUANCE_CALLOUT_URL` | `tokenIssuanceCallout.url` | unset (off) | Absolute `http:` or `https:` URL. An empty value counts as unset. |
| `TOKEN_ISSUANCE_CALLOUT_RESOURCE` | `tokenIssuanceCallout.resource` | unset | **Required with the URL.** The app id (GUID) or app id URI of the receiver's app registration in the emulator's directory; the bearer token's `aud`. Ignored without the URL. |
| `TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS` | `tokenIssuanceCallout.timeoutMs` | `2000` | Integer 200-2000. |
| `TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES` | `tokenIssuanceCallout.maxRetries` | `1` | `0` or `1`. |
| `TOKEN_ISSUANCE_CALLOUT_APP_IDS` | `tokenIssuanceCallout.appIds` | empty (every app) | Comma-separated client app ids (a JSON array in the config file), compared case-insensitively. Only tokens issued to these client apps call the receiver. |

The resource app is resolved at call time, so it may be added after start-up. At start-up the emulator logs
one line with the target, resource, timeout, retries and apps, and a warning when the resource matches no
registered application (every token request then fails with `1003016` until it does).

```json
{
  "tokenIssuanceCallout": {
    "url": "http://localhost:5000/claims",
    "resource": "api://claims-receiver",
    "timeoutMs": 2000,
    "maxRetries": 1,
    "appIds": []
  }
}
```

## Request

`POST <url>` (the query string is kept), `Content-Type: application/json`,
`Authorization: Bearer <token>` (the same app-only token as the OTP callout: `aud` = the receiver's app id,
`azp`/`appid` = `99045fe1-7639-4a75-9d4a-577b6ca3810f`). Redirects are not followed.

```json
{
  "type": "microsoft.graph.authenticationEvent.tokenIssuanceStart",
  "source": "/tenants/{tenantId}/applications/{resourceAppId}",
  "data": {
    "@odata.type": "microsoft.graph.onTokenIssuanceStartCalloutData",
    "tenantId": "{tenantId}",
    "authenticationEventListenerId": "{guid}",
    "customAuthenticationExtensionId": "{guid}",
    "authenticationContext": {
      "correlationId": "{guid}",
      "client": { "ip": "127.0.0.1", "locale": "en-us", "market": "en-us" },
      "protocol": "OAUTH2.0",
      "clientServicePrincipal": { "id": "{guid}", "appId": "{clientId}", "appDisplayName": "{name}", "displayName": "{name}" },
      "resourceServicePrincipal": { "id": "{guid}", "appId": "{resourceAppId}", "appDisplayName": "{name}", "displayName": "{name}" },
      "user": {
        "createdDateTime": "2026-01-01T00:00:00Z",
        "displayName": "Alice",
        "givenName": "Alice",
        "id": "{user object id}",
        "mail": "alice@example.test",
        "surname": "Example",
        "userPrincipalName": "alice@example.test",
        "userType": "Member"
      }
    }
  }
}
```

| Field | Source |
|---|---|
| `type`, `data.@odata.type`, `protocol` | Constants from Microsoft's reference. |
| `source`, `resourceServicePrincipal.appId` | The access token's audience as an app id (an app id URI is resolved). For Microsoft Graph, which has no registration, `source` and `resourceServicePrincipal.appId` carry Graph's application id `00000003-0000-0000-c000-000000000000` and the name is `Microsoft Graph`, as Entra sends. The reference repeats the client app here. |
| `tenantId` | The configured `TENANT_ID`. |
| `authenticationEventListenerId`, `customAuthenticationExtensionId` | Stable GUIDs derived from the tenant id (the emulator has no listeners or extensions). |
| `correlationId` | A new GUID per call. |
| `client.ip` | The caller's IP address as the server sees it (`127.0.0.1` when unknown). |
| `client.locale`, `client.market` | `en-us` (the emulator does not carry the request language to the token endpoint). |
| `clientServicePrincipal`, `resourceServicePrincipal` | `id` is a stable GUID derived from tenant and app id, the names are the app's display name (its id when it is not registered). |
| `user` | The signed-in user. Only the fields the emulator stores are sent: `createdDateTime`, `displayName`, `givenName`, `id` (the object id), `mail`, `surname`, `userPrincipalName`, and `userType` (always `Member`). `companyName`, `onPremises*` and `preferredLanguage` are not sent. A null field is omitted. |

## Response

The receiver must answer **HTTP 200** with `Content-Type: application/json` and exactly one
`provideClaimsForToken` action:

```json
{
  "data": {
    "@odata.type": "microsoft.graph.onTokenIssuanceStartResponseData",
    "actions": [
      {
        "@odata.type": "microsoft.graph.tokenIssuanceStart.provideClaimsForToken",
        "claims": { "DateOfBirth": "01/01/2000", "CustomRoles": ["Writer", "Editor"] }
      }
    ]
  }
}
```

- `claims` is required (use `{}` for none). Values are strings or arrays of strings: booleans, numbers and
  objects are refused, as Entra refuses them. A claim name must not be empty.
- All keys and values together may be at most 3 KB.
- The action type is compared case-insensitively and a leading `#` is accepted. `data.@odata.type` is not
  checked.

## Which claims reach the tokens

The returned claims are added to **both** the ID token and the access token of the response, under the names
the receiver used.

In Entra the claims are emitted only when the application's claims mapping policy lists them (and can rename
them with `JwtClaimType`). Entra Local has no such mapping: every returned claim is added, unless it is
protected. This is a known difference; use the claim names you want to see in the token.

These claims are **never overwritten**: a returned claim in Entra's JWT restricted claim set (compared
case-insensitively) is dropped and a warning is logged. The set is the one in Microsoft Learn,
[Claims customization: JWT restricted claim set](https://learn.microsoft.com/en-us/entra/identity-platform/reference-claims-customization#json-web-token-jwt-restricted-claim-set),
for example `iss`, `aud`, `sub`, `oid`, `tid`, `exp`, `iat`, `nbf`, `ver`, `azp`, `appid`, `scp`, `roles`,
`wids`, `groups`, `email`, `preferred_username`, `upn`, `unique_name`, `nonce`, `auth_time`, `uti`, `rh`,
`sid`, `aio`, `idtyp`, `amr`, `acr`, `idp`, `ipaddr`, `puid`, `tenant_*`, and any name starting with `xms_`
or `extn.`. See `PROTECTED_CLAIMS` in `src/identity/tokenIssuanceCallout.ts` for the full list. Profile
claims such as `name`, `given_name` and `family_name` are not restricted.

Claims from the app's optional-claims configuration are added first; a returned claim with the same name
replaces the optional claim.

## Failures and error mapping

The error codes are the ones of the [OTP send callout](otp-send-callout.md#failures-and-error-mapping), plus:

| Code | Name | When |
|---|---|---|
| 1003007 | NullClaimsResponse | the action has no `claims` (or it is `null`) |
| 1003025 | ResponseClaimsSizeExceeded | the claims are over 3 KB |
| 1003026 | NullOrEmptyClaimKeyNotSupported | a claim name is empty |

A value that is not a string or array of strings, and a `claims` that is not an object, count as
`1003003 InvalidResponseBody`.

When the call fails (after the retries) **no token is issued**; the token request is answered with HTTP 400
`server_error`, `error_codes` `[1100001]` and the description
`AADSTS1100001: Non-retryable error has occurred. Custom extension error <code>.` (the inner 1003xxx code),
the same shape the native authentication code-send failure uses. The authorization code or device code that
was being redeemed is already used up, so the client starts the sign-in again.

## Provisional values

- The failure answer (`server_error` / `1100001`, HTTP 400, the text above) is borrowed from the OTP callout;
  Microsoft does not document what a token request returns when the claims provider fails.
- Which failures Entra retries.
- The `user` object for a user created in the emulator: fields such as `companyName` are not sent.

## Differences from Entra

- `http` receivers are allowed (Entra requires `https`).
- No claims mapping policy: returned claims go into both tokens (see above).
- No listener or application conditions of its own: the callout is global, optionally limited by
  `TOKEN_ISSUANCE_CALLOUT_APP_IDS`.
- Refresh and client credentials do not call the receiver (the refresh behaviour of Entra is unverified).
- No `behaviorOnError` or `claimsMappingPolicy` configuration; the `apiSchemaVersion` of the reference's
  libraries is not sent.
- The target URL is not matched against the resource's domain.
- `client.locale` and `client.market` are always `en-us`, and `correlationId` is not the request's
  `client-request-id`.

## Receivers built on Microsoft's library

`Microsoft.Azure.WebJobs.Extensions.AuthenticationEvents` (Azure Functions) validates the bearer token before
your function runs. Point it at the emulator:

| Setting | Value |
|---|---|
| `AuthenticationEvents__AuthorityUrl` | `<origin>/<tenant id>`, for example `https://login.localtest.me:8443/<tenant id>`; the library appends `/v2.0/.well-known/openid-configuration` |
| `AuthenticationEvents__AudienceAppId` | the receiver app's id (the app named by `TOKEN_ISSUANCE_CALLOUT_RESOURCE`) |
| `AuthenticationEvents__AuthorizedPartyAppId` | `99045fe1-7639-4a75-9d4a-577b6ca3810f` |

The emulator's token satisfies what the library checks (read from the library's source): a `ver` claim of
`2.0`, `azp` equal to the authorized party, `iss` equal to the `issuer` of the discovery document, `aud` equal
to the audience app id, a signature the discovery document's keys verify, and a valid lifetime. The library
must be able to reach the emulator (and trust its certificate) to fetch the metadata. Its request types
deserialize the `user` object with the field names above.
