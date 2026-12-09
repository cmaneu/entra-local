# MSAL client configuration (per platform)

How to point each MSAL library at a running **Entra Local** emulator. The emulator is a custom
(non-Microsoft) authority, so the common thread across every platform is: **use the concrete-GUID
authority** and **disable instance discovery** (no egress to `login.microsoftonline.com`).

This is the canonical reference for feature **#13 (MSAL compatibility validation)** and the
Iteration 3 samples (#18–#22). It mirrors the configuration matrix in
`specs/2026-06-22_13-msal-compat-validation.md`, validated by the real-MSAL e2e suite
(`test/e2e/*.e2e.ts`) and the MSAL.NET / MSAL Python smoke-tests (`test/compat/`).

## Canonical values

`<origin>` is the **login** origin the emulator advertises. With the default local domains (#26)
that is `https://login.entra.localhost:8443` for `npm start` / the SEA binary; the **Docker image**
defaults to the loopback compat origin `https://localhost:8443` (`ORIGIN_MODE=compat`), and the
legacy `PUBLIC_ORIGIN` mode likewise collapses every surface onto one host. Pick one origin per
client and use it consistently — MSAL validates that the discovery `issuer` matches the configured
authority.

- **Authority:** `<origin>/<tenantId>` — e.g. `https://login.entra.localhost:8443/11111111-1111-1111-1111-111111111111`.
- **Tenant id:** `11111111-1111-1111-1111-111111111111` (fixed).
- **Discovery route:** `<origin>/<tenantId>/v2.0/.well-known/openid-configuration` (note the `/v2.0`).
- **Issuer (`iss`):** `<origin>/<tenantId>/v2.0` — a concrete GUID, **not** `{tenantid}`-templated.
- **Graph base:** `https://graph.entra.localhost:8443/v1.0` (compat/loopback: `https://localhost:8443/graph/v1.0`).
  The discovery `userinfo_endpoint` points at the Graph origin's `/oidc/userinfo`.
- **JWKS:** RS256 keys published as `n`/`e`/`kid` (no `x5c`); signature verification works from those.
- **Cert trust:** the emulator serves a self-signed wildcard TLS cert (`<TLS_CERT_DIR>/cert.pem`,
  covering `*.entra.localhost` + the apex + loopback); each client must trust it (per-platform below).
- **Name resolution:** `*.entra.localhost` does not auto-resolve on every OS, so run
  `entra-local hosts --apply` once (or target the loopback compat origin) before pointing a client at
  the subdomains.

**External ID authority forms.** With a directory file `tenant.domain` (see
[External ID recipe](external-id-recipe.md)), `<origin>/<tenant.domain>` and `<origin>/<subdomain>.onmicrosoft.com`
are accepted as the tenant segment too (the GUID issuer is unchanged). In External ID mode the discovery document
adds the `ciamlogin.com` fields (`cloud_instance_name`, `msgraph_host`, ...) when the issuer host ends in `.ciamlogin.com` or the directory file declares any `userFlows`. The ciamlogin host is not accepted as the tenant segment (`<origin>/<label>.ciamlogin.com/...` answers 404; only the GUID, the domain forms and the literal aliases are), so list `<label>.ciamlogin.com` in `knownAuthorities`.

## Configuration matrix

| Platform | Authority | Key settings | Cert trust |
|---|---|---|---|
| `@azure/msal-browser` | `<origin>/<tenantId>` | `knownAuthorities: ['<host:port>']`; default AAD `protocolMode` (omit `protocolMode: 'OIDC'` — the emulator serves the AAD-layout `/v2.0/.well-known/...`). OIDC mode would require authority `<origin>/<tenantId>/v2.0`. | Browser trusts the cert (CI installs it / Playwright `ignoreHTTPSErrors`). |
| `@azure/msal-node` | `<origin>/<tenantId>` | `knownAuthorities: ['<host:port>']`; default AAD `protocolMode`. | `NODE_EXTRA_CA_CERTS=<cert.pem>` (or a custom `INetworkModule` passing `ca` — see `test/e2e/client-credentials.e2e.ts`). |
| MSAL.NET | `<origin>/<tenantId>` | `.WithAuthority(authority, validateAuthority: false)` + `.WithInstanceDiscovery(false)`. | `.WithHttpClientFactory(...)` whose `HttpClientHandler` pins the emulator `cert.pem` (test-only). |
| MSAL Python | `<origin>/<tenantId>` | `ConfidentialClientApplication(..., authority=<authority>, validate_authority=False, instance_discovery=False)`. | `REQUESTS_CA_BUNDLE=<cert.pem>` / `verify=<cert.pem>`. |

### Why these settings

MSAL's default behaviour probes `https://login.microsoftonline.com/common/discovery/instance`.
Pointing it at an offline custom authority requires **disabling instance discovery** and marking the
authority **known / unvalidated** so MSAL trusts the emulator's own discovery document. The single
fixed tenant returns a concrete-GUID issuer that every token's `iss` matches, so issuer validation
passes when the authority uses the GUID.

`x5c` is intentionally **omitted** from the JWKS — all four MSAL stacks verify RS256 from `n`/`e`/`kid`.
(If a future validator ever hard-requires `x5c`, the fix lives in the JWKS construction of feature #3.)

### Sign-out and `post_logout_redirect_uri`

`logoutRedirect` / `pca.logout` send the browser to `<origin>/<tenantId>/oauth2/v2.0/logout` with
`post_logout_redirect_uri` (`id_token_hint` only when the caller passes `idTokenHint`; never `client_id`). The emulator always clears its SSO session
first. By default it then shows a "signed out" page with a "Return to application" link when the URI
exactly matches one of the client's registered redirect URIs. Set **`LOGOUT_REDIRECT=true`** (or
`"logoutRedirect": true` in the config file) to make it answer `302` to that URI instead, like Entra
(`state` is appended when supplied). Requirements: the URI must be registered as a redirect URI, use
`http`/`https`, and match exactly. `msal-browser` sends no `client_id`/`id_token_hint` on logout, so
with the flag on a URI registered by **any** app in the tenant is accepted when no client is identified;
when a client is identified (`client_id`, or `id_token_hint` `aud`/`azp`) only its own URIs match. With
the flag off, only the identified-client rule applies (and only for the return link).

## SSO session and silent requests

The emulator keeps an SSO cookie (`el_session`) after an interactive sign-in, so `ssoSilent` and
`acquireTokenSilent` fall back to `prompt=none` successfully and a second `acquireTokenPopup` /
`loginRedirect` signs in without a page. With no session, `prompt=none` returns `login_required`
(`AADSTS50058`), which MSAL surfaces as `InteractionRequiredAuthError`. `max_age`, `prompt=login` and
`login_hint` behave as described in [sign-in-behaviour.md](sign-in-behaviour.md).

## Worked examples

The runnable references live in:

- `test/compat/dotnet/Program.cs` — MSAL.NET `ConfidentialClientApplication` →
  `AcquireTokenForClient` → JWT validation against the JWKS.
- `test/compat/python/smoke.py` — MSAL Python `ConfidentialClientApplication` →
  `acquire_token_for_client` → JWT validation with `pyjwt` + `cryptography`.
- `test/e2e/client-credentials.e2e.ts` — `@azure/msal-node` `acquireTokenByClientCredential`.
- `test/e2e/auth-code.e2e.ts`, `refresh-token.e2e.ts`, `userinfo-logout.e2e.ts` —
  `@azure/msal-browser` sign-in / silent refresh / sign-out.
