# Feature #40 — Graph directory object reads

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Graph directory objects (read)" in [roadmap](roadmap.md).
- **Dependencies:** [#10](2026-06-22_10-minimal-graph.md) (Graph reads),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (user flows, custom attributes, tenant domain),
  [Graph user writes](2026-12-05_40-external-id-graph-user-writes.md) (Graph token and error conventions).
- **Status:** ✅ Implemented (read-only, always on).

> External ID apps, provisioning scripts and infrastructure-as-code read tenant objects from Graph: the app
> registrations, the user flows, the identity providers, the custom authentication extensions and the organization.
> This feature serves those reads from the emulator's own data. User documentation:
> [`docs/graph.md`](../docs/graph.md#directory-objects).

---

## Scope

### In scope

Routes in `src/graph/admin/routes.ts` (shapes in `shapes.ts`, permissions in `permissions.ts`, `$filter` in
`appFilter.ts`), under `/graph/v1.0` (and the compat `/v1.0` alias where it exists):

| Endpoint | Backed by |
|---|---|
| `GET /applications`, `/applications/{object id}`, `/applications(appId='{appId}')` | app registrations |
| `GET /servicePrincipals`, `/servicePrincipals/{object id}`, `/servicePrincipals(appId='{appId}')` | app registrations |
| `GET /applications/{object id}/extensionProperties`, `POST /directoryObjects/getAvailableExtensionProperties` | `extensionAppId` + `customAttributes` |
| `GET /identity/authenticationEventsFlows`, `/{id}`, `/{id}/conditions/applications/includeApplications` (also under the `microsoft.graph.externalUsersSelfServiceSignUpEventsFlow` cast) | `userFlows` |
| `GET /identity/identityProviders` | built-in provider and federated providers |
| `GET /identity/customAuthenticationExtensions` | `OTP_SEND_CALLOUT_*`, `TOKEN_ISSUANCE_CALLOUT_*` |
| `GET /organization`, `/organization/{tenant id}` | tenant and directory file |

- **Object ids.** The store keys apps by `appId`; the object `id` is a stable GUID derived from the tenant and `appId`
  (different for the application and the service principal). `/applications/{id}` takes the object id only (an
  `appId` is a 404); the `(appId='…')` form takes the `appId`, quotes raw or percent-encoded.
- **Application fields:** `displayName`, `identifierUris`, `signInAudience` (`AzureADMyOrg`), `web` / `spa` /
  `publicClient` redirect URIs, `api.oauth2PermissionScopes`, `api.requestedAccessTokenVersion` (the effective
  version), `appRoles`, `optionalClaims`, `groupMembershipClaims`, `passwordCredentials` (never `secretText`).
- **Extensions app.** When the directory declares `extensionAppId` and no app uses it, the list contains a synthetic
  `b2c-extensions-app. Do not modify. Used by AADB2C for storing user data.`; its `extensionProperties` are the
  custom attributes (`name` `extension_<appId without dashes>_<Name>`, `dataType` `String` / `Boolean` / `Integer`,
  `targetObjects` `["User"]`); other applications have none.
- **User flows** are `microsoft.graph.externalUsersSelfServiceSignUpEventsFlow` objects with
  `conditions.applications.includeApplications`, `onAuthenticationMethodLoadStart.identityProviders` and
  `onAttributeCollection` (`email` first, every attribute required).
- **Identity providers:** `EmailPassword-OAUTH` with `REQUIRE_PASSWORD`, else `EmailOtpSignup-OAUTH`; federated
  providers of the directory file with `clientSecret` masked as `******`.
- **Custom authentication extensions:** one `onOtpSendCustomExtension` and one `onTokenIssuanceStartCustomExtension`
  per configured callout, with `endpointConfiguration.targetUrl` and `authenticationConfiguration.resourceId`; ids
  equal the `customAuthenticationExtensionId` each callout sends.
- **Organization:** `tenantType` `CIAM` in an External ID directory (issuer host ends in `.ciamlogin.com` or the file
  declares user flows), else `AAD`; `verifiedDomains` lists the initial domain
  (`<first label of tenant.domain>.onmicrosoft.com`, else `<tenantId>.onmicrosoft.com`) and `tenant.domain`.
- `$select` keeps the named properties plus `id`; `$top` and `@odata.nextLink` page the lists; `$filter` on
  applications and service principals accepts `id`, `appId` and `displayName` with `eq` or `startswith`, joined by
  `and`.

### Out of scope

- Writes to any of these objects, `$expand`, `$count`, other `$filter` forms, other properties of the Graph schema,
  OAuth2 permission grants, directory roles.

## Authorization and errors

- Bearer token for the Graph audience. An app-only token (no `oid`) always passes; a delegated token needs one of the
  listed scopes in `scp`, otherwise `403 Authorization_RequestDenied`:

  | Endpoint | Scopes (any one) |
  |---|---|
  | `/applications`, `/servicePrincipals`, extension properties | `Application.Read.All`, `Application.ReadWrite.All`, `Directory.Read.All`, `Directory.ReadWrite.All`, `Directory.AccessAsUser.All` |
  | `/identity/authenticationEventsFlows` | `EventListener.Read.All`, `EventListener.ReadWrite.All` |
  | `/identity/identityProviders` | `IdentityProvider.Read.All`, `IdentityProvider.ReadWrite.All` |
  | `/identity/customAuthenticationExtensions` | `CustomAuthenticationExtension.Read.All`, `CustomAuthenticationExtension.ReadWrite.All` |
  | `/organization` | `Organization.Read.All`, `Organization.ReadWrite.All`, the directory scopes above; `User.Read` returns only `id`, `displayName`, `verifiedDomains` |

- Missing, invalid or wrong-audience token: `401 InvalidAuthenticationToken`. Unknown id: `404
  Request_ResourceNotFound`. A `$filter` outside the subset: `400 Request_UnsupportedQuery`.
- `/me`, `/users` and `/groups` keep checking no permission. **Provisional:** Graph accepts more roles and permission
  combinations; the property shapes of identity providers and custom extensions are modelled on the Graph reference.

## Acceptance criteria

1. Each listed endpoint answers 401 without a token and 403 for a delegated token without a listed scope; with the
   scope it answers 200.
2. `/applications` lists registrations in Graph shape (with `passwordCredentials` but no secret) and the synthetic
   extensions app when declared; `$filter` by `appId` and `displayName`, `$select` and `$top` work.
3. `/applications/{object id}` returns the application, an `appId` is a 404, `(appId='…')` works with raw and
   percent-encoded quotes; the same for service principals.
4. Extension properties list the custom attributes on the extensions app only, with the mapped data types;
   `getAvailableExtensionProperties` answers the same set.
5. User flows list as `externalUsersSelfServiceSignUpEventsFlow`; one flow and its `includeApplications` can be read,
   an unknown id is 404; without user flows the list is empty.
6. Identity providers list the built-in provider (`EmailOtpSignup-OAUTH` without passwords) and add federated ones
   when declared; custom authentication extensions list the configured callouts and are empty without them.
7. `/organization` reports `CIAM` with the verified domains in an External ID directory, `AAD` otherwise; the
   `<tenantId>.onmicrosoft.com` domain is the only one without a `tenant.domain`; a `User.Read` token sees only the
   limited properties.

## Tests

- Integration: `test/integration/graph-admin-reads.test.ts` (authorization, applications, service principals,
  extension properties, flows, identity providers, custom extensions, organization).
