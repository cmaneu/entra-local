# External ID

How to run Entra Local as a stand-in for a Microsoft Entra External ID (CIAM) tenant. This page is the hub: it
lists every External ID setting and links the page for each feature. One emulator stands for one tenant: the
tenant id, issuer and directory are per instance. Values such as `contoso-dev`, `example.test` and the GUIDs are
placeholders.

The External ID features are **opt-in**: without the settings below none of them is active. A few smaller changes
are always on; see [Always-on changes](#always-on-changes).

> **Warning: development only.** Never expose the emulator port. Self-service and native sign-up, password
> reset and the unauthenticated code outbox (`/admin/api/outbox`) let anyone who can reach the port create or
> take over accounts and read every one-time code, and the callouts post a bearer token and the codes to any URL
> you configure. Keep it bound to `localhost` (or a trusted LAN while testing a phone).

## What turns External ID mode on

Two explicit signals, either is enough:

- `ISSUER` (or `issuer`) is on `.ciamlogin.com`, for example `https://<tenantId>.ciamlogin.com/<tenantId>/v2.0`.
  Tokens carry that issuer; discovery, token and JWKS URLs stay on the emulator origin.
- The [directory file](directory-file.md) declares at least one entry in `userFlows`.

In this mode the discovery document carries the extra fields of a `ciamlogin.com` document (see
[SPA](#spa-msaljs)), and access tokens default to version 2 with the app GUID as `aud` (see
[API validation](#api-validation-microsoftidentityweb)). The other features below are separate switches and work
without the mode.

## Settings

| Setting | Env var / config key | Default | What it does | Page |
|---|---|---|---|---|
| Issuer | `ISSUER` / `issuer` | derived from the origin and tenant | A `.ciamlogin.com` issuer turns External ID mode on. | this page |
| Directory file | `SEED_FILE` / `seedFile` | unset | Declares apps, users, attributes, flows and providers. | [Directory file](directory-file.md) |
| Self-service sign-up | `SELF_SERVICE_SIGNUP` / `selfServiceSignUp` | `false` | "No account? Create one" and `prompt=create`; gates native sign-up. | [Self-service](self-service.md) |
| Password reset | `PASSWORD_RESET` / `passwordReset` | `false` | "Forgot password?"; needs `REQUIRE_PASSWORD`; gates native reset. | [Self-service](self-service.md) |
| Require password | `REQUIRE_PASSWORD` / `requirePassword` | `false` | Password form instead of the account picker; sign-up asks for a password. | [Self-service](self-service.md) |
| Native authentication | `NATIVE_AUTH` / `nativeAuth` | `false` | The native authentication API (sign-in, sign-up, reset). | [Native authentication](native-auth.md) |
| Graph writes | `GRAPH_WRITES` / `graphWrites` | `false` | User create, update, delete and `$batch`. | [Graph](graph.md) |
| Sign-out redirect | `LOGOUT_REDIRECT` / `logoutRedirect` | `false` | Redirect to a registered `post_logout_redirect_uri`. | [MSAL client configuration](msal-client-config.md#sign-out-and-post_logout_redirect_uri) |
| OTP send callout | `OTP_SEND_CALLOUT_URL`, `_RESOURCE`, `_TIMEOUT_MS`, `_MAX_RETRIES` | off; `2000`; `1` | Posts every e-mail code to your endpoint. | [OTP send callout](otp-send-callout.md) |
| Token issuance callout | `TOKEN_ISSUANCE_CALLOUT_URL`, `_RESOURCE`, `_TIMEOUT_MS`, `_MAX_RETRIES`, `_APP_IDS` | off; `2000`; `1`; all apps | Adds claims from your endpoint to delegated tokens. | [Token issuance callout](token-issuance-callout.md) |
| Attribute collection callouts | `ATTRIBUTE_COLLECTION_START_URL`, `ATTRIBUTE_COLLECTION_SUBMIT_URL`, `ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE`, `_TIMEOUT_MS`, `_MAX_RETRIES`, `_APP_IDS` | off; `2000`; `1`; all apps | Calls your endpoint before the sign-up attribute page and before the user is created. | [Attribute collection callout](attribute-collection-callout.md) |
| `userFlows[].mfa` | directory file | none | E-mail one-time passcode as a second factor for the flow's apps. | [Multifactor authentication](mfa.md) |
| `userFlows[].signInMethod` | directory file | `emailPassword` | `emailOtp` signs in passwordless with an e-mail code. | [Sign-in behaviour](sign-in-behaviour.md) |
| `identityProviders`, `userFlows[].identityProviders` | directory file | none | Simulated Google, Facebook, Apple and custom OIDC sign-in. | [Federation](federation.md) |

Each callout needs its `_RESOURCE` (the receiver's app registration) together with its URL. Callout timeouts are
200 to 2000 ms and retries 0 or 1. The full environment table is in the
[README](../README.md#development).

## Always-on changes

These apply without any setting, to every setup:

- OAuth errors: `error_description` ends with `Trace ID`, `Correlation ID` and `Timestamp` lines, as in Entra. The
  timestamp format is `YYYY-MM-DD HH:MM:SSZ`.
- Sign-in: `max_age` is validated (a malformed value is `invalid_request`) and, together with `login_hint`, decides
  whether an SSO session is reused; `auth_time` is emitted when `max_age` is sent. See
  [sign-in behaviour](sign-in-behaviour.md).
- Grants: the authorization-code, device-code and refresh-token grants reject a disabled user (`AADSTS50057`) and a
  missing one (`AADSTS50034`); the refresh check runs before the token is rotated.
- Admin API: deleting a user or an app also removes its authorization codes, refresh tokens and device codes.
- Graph: directory-object reads are always served, and Graph errors carry `innerError` (see [Graph](graph.md)).
- Database: `schema_migrations.name` is recorded, and start-up fails with a reset hint when a recorded name differs
  from the code's.

## Directory file

The [directory file](directory-file.md) declares what the tenant contains. For an External ID stand-in:

- `tenant.id` and `tenant.domain` (the default issuer of user identities).
- Apps: the SPA or mobile client (public, with redirect URIs), the API (with `appIdUri`, scopes, app roles), and
  the receiver app of each callout (an `appIdUri` the callout token is issued for).
- `extensionAppId` and `customAttributes` for extension attributes (wire name
  `extension_<extensionAppId without dashes>_<Name>`).
- `userFlows` for the attributes each app collects at sign-up, the sign-in method, MFA and the social providers.
- `identityProviders` for the simulated federated providers.
- `users[].identities` (`emailAddress`, `userName` or `federated`) and `users[].customAttributes`.

With the Docker image, mount the file and set `SEED_FILE` to the container path. The Helm chart declares no
extra volumes, so `SEED_FILE` there needs a custom volume.

## Hosted sign-up and password reset

`SELF_SERVICE_SIGNUP=true` adds "No account? Create one" (and `prompt=create`) to the hosted sign-in page, and
`PASSWORD_RESET=true` (with `REQUIRE_PASSWORD=true`) adds "Forgot password?". Both verify an e-mail with a
simulated code. Hosted sign-up collects the attributes of the app's user flow and creates the user with its
identities and custom attributes. See [Self-service](self-service.md).
[`test/e2e/self-service-signup.e2e.ts`](../test/e2e/self-service-signup.e2e.ts) runs the journey against a real
server.

## Native authentication

`NATIVE_AUTH=true` serves the External ID native authentication API: sign-in (`initiate`, `challenge`,
`password` and `oob` grants), sign-up and password reset (with `SELF_SERVICE_SIGNUP` / `PASSWORD_RESET`) and the
`continuation_token` grant. See [Native authentication](native-auth.md).
[`test/e2e/native-auth-sdk.e2e.ts`](../test/e2e/native-auth-sdk.e2e.ts) drives it with the official SDK.

## Where codes appear

The emulator never sends e-mail. Every one-time code (hosted and native, sign-up, sign-in, reset and MFA) is
available in three places:

- the server log (`[simulated e-mail] verification code for <address>: <code> ...`);
- `GET /admin/api/outbox?to=<address>`: unauthenticated, newest first, the last 100, in memory (see
  [Reading codes](native-auth.md#reading-codes));
- the "Simulated e-mail" panel on the hosted pages.

With an [OTP send callout](otp-send-callout.md) configured, each code is posted to your endpoint first; the log
line, outbox entry and panel appear only when that call succeeds.

## Callouts

The emulator calls your REST endpoint the way External ID calls a custom authentication extension. Each call
carries `Authorization: Bearer <token>`, signed with the emulator's key and issued for the app named by the
callout's `_RESOURCE`.

| Callout | When | Page |
|---|---|---|
| OnOtpSend | Before a one-time code is issued. A failed call issues no code. | [OTP send callout](otp-send-callout.md) |
| OnTokenIssuanceStart | While a delegated token (authorization code, device code, native authentication) is issued; the returned claims go into the ID and access tokens. | [Token issuance callout](token-issuance-callout.md) |
| OnAttributeCollectionStart / Submit | Before the sign-up attribute page renders (prefill, block) and after it is submitted (modify, validation errors, block), hosted and native. | [Attribute collection callout](attribute-collection-callout.md) |

Receiver notes:

- Use an http receiver URL. The emulator runs on Node, which does not trust the ASP.NET developer certificate.
- From a container the receiver on the host is `host.docker.internal`; on Linux Docker Engine add
  `--add-host=host.docker.internal:host-gateway` to the emulator container.
- Validate the token like any API token against the emulator discovery document: issuer = the CIAM issuer,
  audience = the GUID of the app named by the callout's `_RESOURCE`. For OTP send, `azp` is
  `99045fe1-7639-4a75-9d4a-577b6ca3810f` (the well-known authentication events app id, which the emulator uses
  for these tokens).
- OTP send body: the flow is `data.authenticationContext.requestType`, the address `data.otpContext.identifier`
  and the code `data.otpContext.onetimecode`. Microsoft documents only the `signUp` request type; `signIn` and
  `passwordReset` are provisional until captured from a real tenant.
- Answer 200 with the `continueWithDefaultBehavior` action:
  `{"data":{"@odata.type":"microsoft.graph.OnOtpSendResponseData","actions":[{"@odata.type":"microsoft.graph.OtpSend.continueWithDefaultBehavior"}]}}`.

## Federation (Google, Facebook, Apple, custom OIDC)

Declare `identityProviders` and list them in a user flow; the hosted sign-in page then shows "Continue with
<provider>" buttons that lead to a simulated provider page (no network call), and `domain_hint=google.com`
skips the picker. Users are created just in time and ID and access tokens carry the `idp` claim. See
[Federation](federation.md).

## Multifactor authentication

`userFlows[].mfa` requires an e-mail one-time passcode after the password for the flow's apps, on the hosted
pages and in native authentication (`mfa_required`, `/introspect`, `mfa_oob`); tokens carry `amr`. It stands in
for Conditional Access, which is not emulated. See [Multifactor authentication](mfa.md).

## Sign-in behaviour

The hosted pages honour the SSO session, `prompt` (`none`, `login`, `select_account`, `create`), `max_age` (and
the `auth_time` claim) and `login_hint`; a user flow with `signInMethod: emailOtp` signs in with an e-mail code
instead of a password. See [Sign-in behaviour](sign-in-behaviour.md).

## Browser and native flows

An app can sign users in through the hosted pages (the browser flow, `/authorize`) or through the native
authentication API (`/initiate`, `/challenge`, `/token`). Both read the same user-flow configuration and issue
tokens through the same token builder, so the same user gets the same claims either way.
[`test/integration/flow-parity.test.ts`](../test/integration/flow-parity.test.ts) asserts that the two flows
issue equal claims, and [`test/e2e/native-auth-flows.e2e.ts`](../test/e2e/native-auth-flows.e2e.ts) drives the
native flows (OTP sign-in, MFA, the attributes step, the `redirect` fallback) with the official SDK.

| Capability | Browser (hosted) | Native |
|---|---|---|
| Password sign-in | Password form (`REQUIRE_PASSWORD`). | `password` grant, whenever the account has a password. |
| E-mail OTP sign-in | An `emailOtp` flow shows the e-mail page, then the code page. | `/challenge` chooses `oob`; the `oob` grant redeems it. |
| Sign-up (password / OTP-only) | "Create one"; asks a password only with `REQUIRE_PASSWORD`, never in an `emailOtp` app. The e-mail OTP page offers it too. | `signup/*`; `credential_required` only under the same rule; a `password` sent at `start` is ignored in an `emailOtp` app. |
| Attribute collection incl. extension attributes | The profile step shows the flow's attributes, extension attributes included. | `attributes_required` / `required_attributes`, then `attributes`; the same attributes and validation. |
| Attribute-collection callouts | OnAttributeCollectionStart / Submit around the profile step. | The same callouts around the attributes step. |
| OnOtpSend | Before every code (sign-up, sign-in, reset, MFA). | The same, at `challenge`. |
| OnTokenIssuanceStart | At the authorization-code redemption (and the device code). | At the token-issuing grants (`password`, `oob`, `mfa_oob`, `continuation_token`). |
| Password reset | "Forgot password?" page (`PASSWORD_RESET`). | `resetpassword/*`. |
| MFA e-mail OTP | "Verify your identity" page after the first factor. | `mfa_required` capability, `/introspect`, `mfa_oob`. |
| Federation | Provider buttons and `domain_hint`. | Browser only: `initiate` answers `redirect` for a federated-only account. |
| SSO, `prompt`, `max_age`, `login_hint` | `el_session` cookie and the parameters. | Browser only: native has no session; `login_hint` travels only in the fallback. |
| Refresh | `refresh_token` grant (with `offline_access`). | The same grant and the same tokens. |
| Sign-out | `/logout` clears the SSO session. | None: the native API has no sign-out, the app discards its tokens. |
| Disabled / deleted users | Refused at the code, device-code and refresh redemption (`AADSTS50057` / `AADSTS50034`). | The same codes, also at the credential step. |
| `redirect` fallback | Target of the fallback. | Answers `{ "challenge_type": "redirect" }`; the SDK falls back to `loginRedirect` with the `loginHint`. |

### Known differences from real Entra

- A refresh drops `amr` and the original `auth_time` from the tokens it issues.
- Native authentication is enabled globally by `NATIVE_AUTH`, not per app.
- Browser-flow error responses carry fewer AADSTS codes than the native ones.
- OnAttributeCollectionStart fires on every hosted sign-up, but natively only when attributes are still missing.
- An account without a password in an `emailPassword` app signs in by code natively, but cannot sign in through
  the hosted password form; hosted reset sets a password for it, while native reset answers `invalid_request` (500222).
- MFA method registration (`/register/v1.0/*`) is not emulated.

## Graph

With `GRAPH_WRITES=true` the emulator serves user create, update, delete and `$batch`, so a service that
provisions External ID users with the Graph SDK runs locally. Read-only views of applications, service
principals, extension properties, user flows, identity providers, custom authentication extensions and the
organization need no flag. See [Graph](graph.md) and [Graph SDK](#graph-sdk) below.

## API validation (Microsoft.Identity.Web)

Set `Instance` to `https://localhost:<port>/`, `TenantId` and `ClientId` as for any emulator tenant. With the
CIAM issuer the token `iss` differs from the metadata origin, so keep the issuer and the discovery URL separate
if you configure `TokenValidationParameters` yourself: `ValidIssuer` is the CIAM issuer, metadata comes from
`<origin>/<tenantId>/v2.0/.well-known/openid-configuration`.

Client-credentials tokens: request the scope `<api app guid>/.default`. A scope on a registered app id URI
(`api://.../.default`) works too. With the CIAM issuer (`ISSUER` on `.ciamlogin.com`) or a directory file that
declares user flows, the emulator treats the resource app as requesting access-token version 2 and uses the app's GUID
as the audience, as Entra v2.0 does, so `aud` is the GUID either way. Set `requestedAccessTokenVersion: 1` on the app
to get the requested identifier (`api://...`) instead. Outside External ID mode an unset version keeps the requested
identifier as `aud`; see [Access-token version and `aud`](token-configuration.md#access-token-version-and-aud).

## SPA (MSAL.js)

- `authority`: `https://localhost:<port>/<tenantId>`.
- `knownAuthorities`: `localhost:<port>` and `<tenantId>.ciamlogin.com` (External ID authorities are checked
  against this list).
- `postLogoutRedirectUri`: a redirect URI registered on an app in the file, with `LOGOUT_REDIRECT=true`.

See [MSAL client configuration](msal-client-config.md) for the other platforms.

**Authority forms.** With a directory file that sets `tenant.domain`, the `{tenant}` path segment also accepts
that domain and `<subdomain>.onmicrosoft.com` (case-insensitive), next to the GUID and `common`, `organizations`,
`consumers`. MSAL turns an authority `https://<subdomain>.ciamlogin.com/` into
`https://<subdomain>.ciamlogin.com/<subdomain>.onmicrosoft.com/`, so a client configured that way works against
`https://localhost:<port>/<subdomain>.onmicrosoft.com`. Every form resolves to the one configured tenant; the
`issuer` stays in GUID form (set `ISSUER` to the `ciamlogin.com` form as above). The ciamlogin host itself is not a tenant segment (`/<label>.ciamlogin.com/...` answers 404): put it in `knownAuthorities`. Without a directory domain only the
GUID and the literal aliases are accepted.

**Discovery.** In External ID mode (the issuer host ends in `.ciamlogin.com`, or the directory file declares any `userFlows`) the discovery document also carries what a `ciamlogin.com` document has:
`request_uri_parameter_supported`, `http_logout_supported`, `frontchannel_logout_supported`, `kerberos_endpoint`,
`tenant_region_scope`, `cloud_instance_name`, `cloud_graph_host_name`, `msgraph_host` and `rbac_url`.
`tenant_region_scope` is a fixed `NA` (provisional) and `kerberos_endpoint` is advertised but not served. MSAL
skips instance discovery (`/common/discovery/instance`) for `.ciamlogin.com` authorities and reads the document
from `<authority>/v2.0/.well-known/openid-configuration`. Without External ID mode the document is unchanged.

## Graph SDK

With `GRAPH_WRITES=true` the base URL is `<origin>/v1.0`. The .NET Graph SDK builds `$batch` step URLs from the
base path, so it must start with `/v1.0`; `/graph/v1.0` works for reads only.

```csharp
var credential = new ClientSecretCredential(tenantId, clientId, clientSecret, new ClientSecretCredentialOptions
{
    AuthorityHost = new Uri("https://localhost:8443"),
    DisableInstanceDiscovery = true,
});
var graph = new GraphServiceClient(credential, ["https://graph.microsoft.com/.default"],
    "https://localhost:8443/v1.0");
```

The scope is `https://graph.microsoft.com/.default`: the emulator validates `aud` against the Graph resource id
(see [Graph](graph.md)). The app-only token must come from an app in the directory file with a secret; the
emulator accepts app-only tokens for writes.

## Mobile on a LAN

A phone cannot reach `localhost` on the development machine.

- Set `PUBLIC_ORIGIN` to an origin the phone can reach (`https://<lan host>:<port>`) so discovery, JWKS and token
  URLs match what the client uses.
- The TLS certificate must list that host name or IP in its subject alternative names, and the phone must trust
  it. Use `TLS_CERT` and `TLS_KEY` for your own pair.
- The Android emulator reaches the host as `10.0.2.2`; add that address to the certificate as well.
- Bind to the LAN only for the test and close the port afterwards (see the warning at the top).

## Not emulated / provisional

- Not emulated: SMS as a second factor, registering a strong authentication method, Conditional Access
  (including per-app MFA policy), multiple tenants per instance, real e-mail delivery, and real social
  providers (the provider pages are simulated).
- Discovery extras are provisional: `tenant_region_scope` is a fixed `NA` (real tenants report their region)
  and `kerberos_endpoint` is advertised but not served.
- The `idp` claim values of the social providers, the OTP callout request types `signIn` and `passwordReset`,
  many native-authentication error codes and texts, and the `signInMethod` naming are guesses at External ID
  behaviour. Each feature page marks its own provisional points
  ([native authentication](native-auth.md), [Multifactor authentication](mfa.md),
  [sign-in behaviour](sign-in-behaviour.md), [Federation](federation.md)).
- Graph: the shapes of user flows, identity providers and custom authentication extensions are partial;
  `customAuthenticationExtensions` omits the attribute collection callouts (see
  [Graph](graph.md#differences-from-microsoft-entra)).

## Runnable references

- [`test/e2e/native-auth-sdk.e2e.ts`](../test/e2e/native-auth-sdk.e2e.ts): native authentication with the
  official SDK.
- [`test/e2e/native-auth-flows.e2e.ts`](../test/e2e/native-auth-flows.e2e.ts): native OTP sign-in, MFA, the
  attributes step and the `redirect` fallback with the official SDK.
- [`test/e2e/self-service-signup.e2e.ts`](../test/e2e/self-service-signup.e2e.ts): hosted self-service sign-up.
