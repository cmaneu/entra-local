# Microsoft Graph

Entra Local serves a small Microsoft Graph surface. Reads (`/me`, `/users`, `/groups` and the directory objects
below) are always on. User writes and JSON batching are opt-in with `GRAPH_WRITES`.

> **Warning: development only.** With `GRAPH_WRITES=true` anyone who can reach the port and holds an
> app-only token (a client secret is enough) can create, change and delete users. Keep the port on
> `localhost` or an isolated container.

## Endpoints

| Method and path | Notes |
|---|---|
| `GET /v1.0/me`, `/me/memberOf` | delegated token only |
| `GET /v1.0/users`, `/users/{id or UPN}`, `/users/{id}/memberOf` | `$select` of `identities` and `extension_*`; `$filter` and `$top` on the list |
| `GET /v1.0/groups`, `/groups/{id}`, `/groups/{id}/members` | |
| `GET /v1.0/applications`, `/applications/{object id}`, `/applications(appId='{appId}')` | see [Directory objects](#directory-objects) |
| `GET /v1.0/servicePrincipals`, `/servicePrincipals/{object id}`, `/servicePrincipals(appId='{appId}')` | |
| `GET /v1.0/applications/{object id}/extensionProperties`, `POST /v1.0/directoryObjects/getAvailableExtensionProperties` | the directory's custom attributes |
| `GET /v1.0/identity/authenticationEventsFlows`, `/{id}`, `/{id}/conditions/applications/includeApplications` | the directory file's user flows |
| `GET /v1.0/identity/identityProviders` | |
| `GET /v1.0/identity/customAuthenticationExtensions` | the configured callouts |
| `GET /v1.0/organization`, `/organization/{tenant id}` | |
| `POST /v1.0/users` | `GRAPH_WRITES` |
| `PATCH /v1.0/users/{id or UPN}` | `GRAPH_WRITES` |
| `DELETE /v1.0/users/{id or UPN}` | `GRAPH_WRITES`; hard delete, recorded in the deleted items |
| `DELETE /v1.0/directory/deletedItems/{id}` | `GRAPH_WRITES`; permanent delete |
| `POST /v1.0/users/{id}/revokeSignInSessions` | `GRAPH_WRITES` |
| `POST /v1.0/$batch` | `GRAPH_WRITES`; up to 20 requests |

## Directory objects

Read-only views of the directory that External ID apps and provisioning or IaC scripts call. They need
no flag, authenticate like `/users` and, unlike it, check the permission the Graph reference lists
(see [Tokens and authorization](#tokens-and-authorization)). `$select` keeps the named properties plus
`id`; `$top` and `@odata.nextLink` page the lists.

| Endpoint | Permission (any one; app-only tokens always pass) | Backed by |
|---|---|---|
| `/applications`, `/servicePrincipals` (and `/{id}`, `(appId='…')`) | `Application.Read.All`, `Application.ReadWrite.All`, `Directory.Read.All`, `Directory.ReadWrite.All`, `Directory.AccessAsUser.All` | app registrations |
| `/applications/{id}/extensionProperties`, `getAvailableExtensionProperties` | as `/applications` | `extensionAppId` + `customAttributes` |
| `/identity/authenticationEventsFlows` | `EventListener.Read.All`, `EventListener.ReadWrite.All` | `userFlows` |
| `/identity/identityProviders` | `IdentityProvider.Read.All`, `IdentityProvider.ReadWrite.All` | built-in provider, federated providers |
| `/identity/customAuthenticationExtensions` | `CustomAuthenticationExtension.Read.All`, `CustomAuthenticationExtension.ReadWrite.All` | `OTP_SEND_CALLOUT_*`, `TOKEN_ISSUANCE_CALLOUT_*` |
| `/organization` | `Organization.Read.All`, `Organization.ReadWrite.All`, `Directory.Read.All`, `Directory.ReadWrite.All`, `Directory.AccessAsUser.All`; `User.Read` reads only `id`, `displayName`, `verifiedDomains` | tenant, directory file |

- **Applications and service principals.** The emulator keys apps by `appId`, so the object `id` is a
  stable GUID derived from the tenant and `appId` (different for the application and the service
  principal). `/applications/{id}` takes the object id (an `appId` is a 404); the `(appId='…')` form takes
  the `appId`, with the quotes raw or percent-encoded. Mapped: `displayName`, `identifierUris`,
  `signInAudience` (always `AzureADMyOrg`), `web` / `spa` / `publicClient` redirect URIs (from the
  `web` / `spa` / `native` type), `api.oauth2PermissionScopes`, `api.requestedAccessTokenVersion` (the
  effective version, 2 in an External ID directory), `appRoles`, `optionalClaims`, `groupMembershipClaims`
  and `passwordCredentials` (never `secretText`). `$filter` accepts `id`, `appId` and `displayName`
  with `eq` or `startswith`, joined by `and`; anything else is `400 Request_UnsupportedQuery`.
- **The extensions app.** When the directory file declares `extensionAppId` and no app uses that id, the
  list contains a synthetic `b2c-extensions-app. Do not modify. Used by AADB2C for storing user data.`
  (Learn), which scripts look up by display name. Its `extensionProperties` are the custom attributes:
  `name` `extension_<appId without dashes>_<Name>`, `dataType` `String` / `Boolean` / `Integer` (an `int64`
  attribute is reported as `Integer`, provisional), `targetObjects` `["User"]`. Any other application
  has none.
- **User flows.** Each flow is a `microsoft.graph.externalUsersSelfServiceSignUpEventsFlow` with
  `conditions.applications.includeApplications` (`{ appId }`), `onAuthenticationMethodLoadStart.identityProviders`
  and `onAttributeCollection` (`attributes`, plus the `attributeCollectionPage` inputs; `email` first,
  every attribute required).
- **Identity providers.** The built-in local provider is `EmailPassword-OAUTH` with `REQUIRE_PASSWORD`,
  else `EmailOtpSignup-OAUTH`. Federated providers (`google`, `facebook`, `apple`, `oidc`) from the
  `identityProviders` array of the directory file are listed too, with `clientSecret` masked as `******`
  (provisional shapes).
- **Custom authentication extensions.** One `onOtpSendCustomExtension` and one
  `onTokenIssuanceStartCustomExtension` per configured callout, with `endpointConfiguration.targetUrl`
  and `authenticationConfiguration.resourceId` (the callout's `resource`). The ids equal the
  `customAuthenticationExtensionId` the callout sends. The target URL is returned as configured.
  The attribute collection callouts are not listed (see [Differences](#differences-from-microsoft-entra)).
- **Organization.** `tenantType` is `CIAM` in an External ID directory (see
  `isExternalIdDirectory`), else `AAD`; `verifiedDomains` lists the initial domain and the directory file's
  `tenant.domain` (default) when it differs. With a `tenant.domain` the initial domain is
  `<first label>.onmicrosoft.com` (the alias the tenant router accepts, for example `contoso.onmicrosoft.com`
  for `contoso.example`); without one it is `<tenantId>.onmicrosoft.com`.

## Enable it

| Environment variable | Config file key | Default |
|---|---|---|
| `GRAPH_WRITES` | `graphWrites` | `false` |

```bash
GRAPH_WRITES=true pnpm start
```

With the flag off the write routes do not exist (JSON 404) and `/v1.0/*` on the compat host stays the
portal SPA.

## Base URLs

| Origin mode | Graph base URL |
|---|---|
| Compat host (`https://localhost:<port>`), needs `GRAPH_WRITES` | `https://localhost:<port>/v1.0` |
| Any host | `https://<host>:<port>/graph/v1.0` |
| Dedicated graph host (`graph.<baseDomain>`) | `https://graph.<baseDomain>:<port>/v1.0` |

The compat alias `/v1.0` only exists with `GRAPH_WRITES` (`/oidc` is not aliased). **Use the `/v1.0` form
with the .NET SDK**, see below.

## Tokens and authorization

Call Graph with a bearer token for the Graph audience (`https://graph.microsoft.com/.default` for
client credentials).

- An **app-only** token (client credentials, no `oid`) may write: the emulator issues no app roles.
- A **delegated** token needs `User.ReadWrite.All`, `Directory.ReadWrite.All` or
  `Directory.AccessAsUser.All` in `scp`, otherwise `403 Authorization_RequestDenied`. Every signed-in user
  gets a Graph-audience token by default, so without this rule any end user could write.
- **This is not a security boundary.** The scope rule only stops the default tokens users get when they
  sign in. Apps are auto-consented, so any public client can ask for `User.ReadWrite.All` and receive a
  token that may write. Treat `GRAPH_WRITES` as development-only for that reason.
- The directory-object reads (above) check the per-endpoint permission: an app-only token passes, a
  delegated token needs one of the listed scopes in `scp`, otherwise `403 Authorization_RequestDenied`.
  The `/me`, `/users` and `/groups` reads check no permission. Provisional: Graph accepts more roles
  and permission combinations than the emulator does.
- Other failures: `401 InvalidAuthenticationToken` (missing, invalid or wrong audience).

## .NET Graph SDK

```csharp
var credential = new ClientSecretCredential(tenantId, clientId, clientSecret,
    new ClientSecretCredentialOptions
    {
        AuthorityHost = new Uri("https://localhost:8443/"),
        DisableInstanceDiscovery = true,
    });
var graph = new GraphServiceClient(credential, ["https://graph.microsoft.com/.default"],
    "https://localhost:8443/v1.0");
```

The emulator's certificate must be trusted (`entra-local trust`) or the transport pinned to it, see
`test/compat/dotnet-graph/Program.cs`, which exercises create, delete and deleted-items batches, PATCH,
`revokeSignInSessions` and an error through the real SDK.

**Why the base URL must start with `/v1.0`.** The SDK's batch serializer removes the first five characters
of the base path from every step URL (it assumes `/v1.0`). With a base such as `/graph/v1.0` each step
becomes `h/v1.0/users/...`, which no route matches: a delete would answer 404 and look like "already
deleted". The batch endpoint rejects a step URL that contains `/v1.0/` with a `400` that names this problem.

## Filtering users

`GET /users?$filter=…` supports a small, strict subset. Filtering happens before paging, and the
`@odata.nextLink` carries the filter, so `$top` pages stay stable.

| Form | Example |
|---|---|
| Sign-in identity | `identities/any(c:c/issuerAssignedId eq 'a@b.com' and c/issuer eq 'contoso.onmicrosoft.com')` |
| Property equality | `mail eq 'a@b.com'`, also `id`, `userPrincipalName`, `displayName`, `givenName`, `surname` |
| Enabled flag | `accountEnabled eq true` |
| Custom attribute | `extension_<appId>_<Name> eq 'x'` (string, number or `true`/`false`) |
| Prefix | `startswith(displayName,'Ann')`, also `mail`, `userPrincipalName`, `givenName`, `surname` |
| Combinations | `and`, `or`, parentheses |

- In an `identities/any(...)` the lambda variable can have any name; `issuer` is optional, and
  `c/signInType eq '…'` is also accepted. Terms may come in either order.
- Strings are single-quoted; `''` is a quote inside a string. String comparisons ignore case.
- Anything else answers `400`: `Request_UnsupportedQuery` ("Unsupported Query.") for a property, function
  or operator outside this list (including the known operators `ne`, `gt`, `ge`, `lt`, `le`, `in`, `has` and
  `not`, and `contains` / `endswith`), `BadRequest` ("Invalid filter clause: …") for malformed text. Earlier
  versions ignored `$filter` and returned every user.
- Not supported: `$count`, `ConsistencyLevel`, `not`, `ne`, `endswith`, `contains`, `$search`, `$orderby`.

## Creating users

```json
{
  "@odata.type": "#microsoft.graph.user",
  "displayName": "Sam Example",
  "identities": [
    { "signInType": "emailAddress", "issuer": "contoso.example", "issuerAssignedId": "sam@example.dev" },
    { "signInType": "userName", "issuer": "contoso.example", "issuerAssignedId": "sam" }
  ],
  "mail": "sam@example.dev",
  "passwordProfile": { "forceChangePasswordNextSignIn": false, "password": "<8-256 characters, 3 of: lower, upper, digit, symbol>" },
  "passwordPolicies": "DisablePasswordExpiration",
  "extension_<extensionAppId>_Login": "sam"
}
```

- The UPN is `userPrincipalName` when given, else `<objectId>@<tenant default domain>` (`tenant.domain` of the
  directory file, else `<tenantId>.onmicrosoft.com`).
- Identities are unique per `(issuer, issuerAssignedId)`, case-insensitively. A `userName` starts with a
  letter or digit and has only letters, digits, `-` and `_`; `issuerAssignedId` is at most 64 and `issuer`
  at most 512 characters. E-mail identities are lower-cased; the issuer is stored as sent.
- The conflict message starts with `Another object with the same value for property` (`identities`,
  `userPrincipalName` or `proxyAddresses`).
- A password that breaks the policy answers `The specified password does not comply with password
  complexity requirements. Please provide a different password.`
- Without `passwordProfile` the user has no password (sign-in by code only).
- `PATCH` accepts `accountEnabled`, `displayName`, `givenName`, `surname`, `mail` (not null),
  `passwordProfile.password` and extensions; other properties are ignored.

## Custom attributes

Declare them in the [directory file](directory-file.md#external-id-directory-model) (`extensionAppId`,
`customAttributes`). Only declared `extension_<extensionAppId without dashes>_<Name>` properties are
accepted, with the declared JSON type (`string`, `boolean`, `int64` = integer). A wrong type or an
undeclared name is a `400`. On PATCH `null` removes the value; other values are merged.

## Batching

`POST /v1.0/$batch` with `{"requests":[{"id","method","url","headers"?,"body"?,"dependsOn"?}]}`:

- 1 to 20 requests, ids unique case-insensitively (a duplicate fails the batch with `400`).
- `url` is relative (`/users`), without `/v1.0/`, dot segments or a nested `$batch`; backslashes and
  control characters are rejected.
- `dependsOn` may name any id of the batch (earlier or later); unknown ids and cycles fail the batch with
  `400`. Requests run one after another in dependency order; a request whose dependency failed answers
  `424`. Responses come back in request order.
- A request with a `body` needs `headers` `Content-Type: application/json`, else that request is `400`.
- The batch answers `200` even when requests fail: read each response's `status`.
- Inner requests use the batch's `Authorization`; each checks its own permission.

## Errors

`{"error":{"code","message","innerError":{"date","request-id","client-request-id"}}}`. `client-request-id`
echoes the request header of the same name. Read errors carry `innerError` too.

## Differences from Microsoft Entra

- Delete is a **hard delete**: the user's sign-in names are free at once; there is no restore and no
  `GET /directory/deletedItems`. Seed (directory file) users come back on restart.
- Passwords may contain Unicode and any non-alphanumeric character counts as a symbol; External ID allows Unicode for Graph-created users ([password policy](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-password-ban-bad-combined-policy)).
- The password rule is the shared policy (8-256 characters, at least 3 of: lowercase, uppercase, digit, symbol); every reason answers the one complexity message.
- Access tokens already issued stay valid after `revokeSignInSessions` until they expire, and stateless
  native-auth continuation tokens are not revoked (refresh tokens, SSO sessions and outstanding
  authorization and device codes are).
- Sign-in by name resolves the UPN first, then the oldest identity of any issuer. An identity you create
  with the same value as another user's UPN (or the same value under two issuers) is accepted, as in
  Entra, but it cannot be used to sign in as its owner.
- `/identity/customAuthenticationExtensions` lists only the OnOtpSend and OnTokenIssuanceStart callouts. The
  OnAttributeCollectionStart and OnAttributeCollectionSubmit callouts (`ATTRIBUTE_COLLECTION_*`) are omitted,
  and user flows report `onAttributeCollectionStart` and `onAttributeCollectionSubmit` as `null`.
- Batches run sequentially. Some error texts and the exact `POST /users` response shape are guesses
  (marked in the [spec](../specs/2026-12-05_40-external-id-graph-user-writes.md)).
- Permissions are not enforced per operation beyond the rules above; in a real tenant permanently
  deleting a user also needs `User.DeleteRestore.All`.
