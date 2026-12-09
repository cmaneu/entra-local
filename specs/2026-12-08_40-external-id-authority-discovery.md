# Feature #40 — Authority addressing and discovery

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "External ID authority and discovery" in [roadmap](roadmap.md).
- **Dependencies:** [#4](2026-06-22_04-oidc-discovery.md) (discovery and tenant aliases),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (`tenant.domain`, user flows),
  [native authentication](2026-12-05_40-external-id-native-auth.md) (native authentication).
- **Status:** ✅ Implemented. Values marked **P** are provisional.

> MSAL builds `https://<subdomain>.ciamlogin.com/<subdomain>.onmicrosoft.com/` authorities for External ID tenants,
> and the official native-auth SDK reads a ciamlogin-style discovery document. This feature lets such a client
> address the emulator the way Microsoft documents it, without changing the default (Entra ID) behaviour. User
> documentation: [`docs/msal-client-config.md`](../docs/msal-client-config.md),
> [`docs/external-id-recipe.md`](../docs/external-id-recipe.md).

---

## Scope

### In scope

- **Tenant domain aliases** (`tenantDomainAliases`, `isAllowedTenant`, `src/http/tenant.ts`). When the directory file
  sets `tenant.domain`, the `{tenant}` path segment also accepts that domain and `<first label>.onmicrosoft.com`
  (case-insensitive), besides the tenant GUID and `common` / `organizations` / `consumers`. Applies to every route
  guarded by `tenantGuard`: discovery, JWKS, authorize, token, device code, logout, federation and native
  authentication.
- The issuer, the endpoints in the discovery document and the token `iss` stay GUID-form whatever alias was used.
- **CIAM discovery extras** (`externalIdExtras`, `src/identity/metadata.ts`) added to the discovery document in an
  External ID directory (`isExternalIdDirectory`: the issuer host ends in `.ciamlogin.com`, or the directory file
  declares user flows):

  | Field | Value |
  |---|---|
  | `request_uri_parameter_supported` | `false` |
  | `http_logout_supported`, `frontchannel_logout_supported` | `true` |
  | `kerberos_endpoint` | `<login origin>/<tenant id>/kerberos` |
  | `cloud_instance_name` | `microsoftonline.com` |
  | `cloud_graph_host_name`, `msgraph_host` | `graph.windows.net`, `graph.microsoft.com` |
  | `rbac_url` | `https://pas.windows.net` |
  | `tenant_region_scope` | `NA` (**P**: real tenants report their region) |

- Official SDK check: the `@azure/msal-browser` 4.x custom-auth bundle (installed as the `@azure/msal-browser-v4`
  alias) signs in, signs up and resets a password against the emulator in headless Chromium.

### Out of scope

- A `ciamlogin.com` host name as the tenant segment (the segment is the domain or GUID; the host belongs to the
  client's `knownAuthorities`), serving the emulator on a real `ciamlogin.com` name, multiple tenants, per-tenant
  issuers.
- Region-specific discovery values.

## Behaviour

| Request | Result |
|---|---|
| `/{tenant domain}/v2.0/.well-known/openid-configuration` with `tenant.domain` set | 200, the document of the GUID tenant |
| `/{label}.onmicrosoft.com/discovery/v2.0/keys` | 200, the JWKS |
| Same path without a `tenant.domain` | 404 `tenant_not_found` (discovery, JWKS) or 400 `invalid_request` (OAuth endpoints) |
| `/{label}.ciamlogin.com/...` as tenant segment | rejected like any unknown tenant |
| Default directory (no user flows, issuer not on `ciamlogin.com`) | discovery document without the extra fields |

## Acceptance criteria

1. With `tenant.domain` `Contoso.onmicrosoft.com`, discovery answers 200 for the GUID, `Contoso.onmicrosoft.com` and
   `contoso.onmicrosoft.com`, with identical bodies whose `issuer` equals the configured issuer; the JWKS answers
   under the domain alias.
2. Without a directory domain the domain forms answer 404.
3. A `contoso.ciamlogin.com` tenant segment answers 404.
4. With an issuer on `ciamlogin.com` (or with user flows) the discovery document carries the fields above; the
   default document carries none of them.
5. The official `msal-browser` 4.x custom-auth SDK completes a password sign-in, a failed sign-in, a sign-up with a
   code from the outbox and a password reset against the emulator.

## Tests

- Integration: `test/integration/authority-addressing.test.ts` (domain aliases, discovery extras),
  `test/integration/discovery.test.ts`.
- E2E: `test/e2e/native-auth-sdk.e2e.ts` (official SDK).
