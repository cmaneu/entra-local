<div align="center">

<img src="assets/entra-local-logo.svg" alt="Entra Local" width="520" />

# Entra Local

**A local, MSAL-compatible emulator of Microsoft Entra ID (formerly Azure AD), for application developers.**

</div>

Entra Local exposes the same OpenID Connect / OAuth 2.0 endpoints that **MSAL** talks to —
plus a minimal Microsoft Graph surface and a web portal to register users and applications.
Point your app's `authority` at the emulator and develop sign-in, token acquisition, and
protected-API calls **offline, with no cloud tenant, and no shared-tenant clutter**.

> [!CAUTION]
> **Local development tool only — intentionally insecure, and a partial emulation.** Entra Local
> trades security for developer ergonomics: an **open, unauthenticated** admin portal and API,
> **self-signed** certificates, **publicly known seeded** users and secrets, and signing keys
> stored unencrypted on disk. It emulates only a **small, fixed slice** of Entra ID. **Run it on
> `localhost` only** — never put real users, passwords, or secrets into it, and never expose it to
> an untrusted network or the public internet. See
> [What it emulates](#what-it-emulates--and-what-it-doesnt) and
> [Security & limitations](#security--limitations).

---

## Why?

Testing against a real Entra ID tenant is slow and heavyweight: it needs cloud access and
admin consent, clutters shared tenants with throwaway app registrations, and can't run
offline or deterministically in CI. Entra Local is a drop-in identity provider that speaks
the same protocols, so your MSAL-based app works against it with only configuration changes.

## Features

- 🔐 **MSAL-compatible OIDC/OAuth2 endpoints** — discovery, JWKS, authorize, token,
  device code, logout, userinfo.
- 🎫 **Supported flows** — Authorization Code + PKCE, Client Credentials, Refresh Token,
  Device Code.
- 🪪 **Real RS256-signed JWTs** — ID and access tokens validatable against a working JWKS
  endpoint.
- 👥 **Minimal Microsoft Graph** — read `/me`, `/users`, `/groups`.
- 🆕 **Entra External ID stand-in (opt-in, dev only)** — the External ID features are opt-in (a few smaller [always-on
  changes](docs/external-id-recipe.md#always-on-changes) apply to every setup); start with the
  [External ID hub](docs/external-id-recipe.md):
  - Hosted self-service sign-up and password reset (`SELF_SERVICE_SIGNUP`, `PASSWORD_RESET`), with a simulated
    e-mail code ([docs](docs/self-service.md)).
  - Native authentication (`NATIVE_AUTH`): sign-in, sign-up and password reset
    ([docs](docs/native-auth.md)). Codes appear in the log and at `/admin/api/outbox`.
  - Callouts to your REST endpoint, like Entra's custom authentication extensions:
    [OnOtpSend](docs/otp-send-callout.md), [OnTokenIssuanceStart](docs/token-issuance-callout.md) and
    [attribute collection](docs/attribute-collection-callout.md).
  - Directory-file features: the [External ID directory model](docs/directory-file.md#external-id-directory-model)
    (sign-in identities, custom attributes, user flows), simulated [social sign-in](docs/federation.md) (Google,
    Facebook, Apple, custom OIDC), e-mail one-time-passcode [MFA](docs/mfa.md) and
    [passwordless sign-in](docs/sign-in-behaviour.md) (`signInMethod: emailOtp`), plus SSO `max_age` /
    `login_hint` / `prompt=none` handling.
  - [Graph](docs/graph.md) user writes and `$batch` (`GRAPH_WRITES`), a `$filter` subset on `GET /users`, and
    read-only directory objects (`/applications`, `/servicePrincipals`, `extensionProperties`,
    `/identity/authenticationEventsFlows`, `/identity/identityProviders`,
    `/identity/customAuthenticationExtensions`, `/organization`).
- 🖥️ **Web portal** — register users, groups, and app registrations; copy ready-to-paste
  MSAL config snippets.
- 💾 **SQLite persistence** — state survives restarts; deterministic seed data for CI.
- 🔒 **HTTPS by default** — auto-generated, persisted self-signed certificate.
- 📦 **Run anywhere** — `npm start`, a single executable, or a Docker container.

## What it emulates — and what it doesn't

Entra Local deliberately emulates a **small, well-defined slice** of Entra ID: the protocol
surface MSAL needs for the most common developer scenarios. Treat anything not listed under
**Supported** as **unsupported** — if your app depends on it, validate against a real tenant.

### ✅ Supported

**Developer scenarios**

- **SPA** — Authorization Code + PKCE (public client).
- **Web app** — Authorization Code with a confidential client secret.
- **Daemon / service** — Client Credentials (app-only token with app roles).
- **CLI / device** — Device Code flow (RFC 8628).
- **Token refresh** — rotating refresh tokens.
- **Protected API + minimal Graph** — call `/me`, `/users`, `/groups` with the access token.
- **Entra External ID stand-in (opt-in)** — self-service and native sign-up, callouts, social sign-in, e-mail
  OTP MFA and Graph user writes; see the [External ID hub](docs/external-id-recipe.md).

**Protocol surface**

- OIDC discovery (`.well-known/openid-configuration`) and JWKS. Each published key includes an
  `issuer` matching discovery and token `iss`, including tenant aliases and explicit `ISSUER` overrides.
- `authorize`, `token`, `devicecode`, `userinfo`, and front-channel `logout`.
- Real RS256-signed ID and access tokens, verifiable against the JWKS endpoint.
- Minimal Microsoft Graph: `/me`, `/users`, `/groups` reads; opt-in user writes and `$batch` (`GRAPH_WRITES`).
- Admin REST API + web portal to manage users, groups, and app registrations.

### ❌ Not emulated

- Multiple / real directories — a **single fixed tenant** only.
- Implicit flow and ROPC (resource-owner password grant).
- On-Behalf-Of (OBO), SAML 2.0, and WS-Federation.
- MFA beyond the e-mail one-time passcode (which is opt-in through the directory file, see
  [MFA](docs/mfa.md)), Conditional Access, Identity Protection, and consent prompts (apps are
  **auto-consented**).
- Certificate / `private_key_jwt` client authentication (client **secrets** only).
- Full Microsoft Graph (most writes and resources) and advanced claims/token policies.

See the [roadmap](specs/roadmap.md) for what may land in later iterations.

## How it works

```text
   Your app (MSAL)                         Entra Local (one process, one :8443 listener)
  ┌───────────────┐                       ┌────────────────────────────────────┐
  │  SPA / Web /  │   authority =         │  login.entra.localhost   STS/OIDC   │
  │ Daemon / CLI  │──login.entra.local──▶ │  graph.entra.localhost   Min. Graph │
  └───────────────┘   :8443/{tenant}      │  portal.entra.localhost  API+Portal │
         ▲                                │  Token service (RS256)              │
         │  validate JWT via JWKS         │  SQLite data store                  │
  ┌──────┴────────┐                       └────────────────────────────────────┘
  │  Resource API │◀──────── JWKS ───────────────────────────┘
  └───────────────┘
```

The three surfaces share one HTTPS listener and are routed by `Host` header. The legacy
`localhost`/`127.0.0.1` origin stays a **backward-compat** host that serves every route, so existing
setups keep working unchanged.

## Running the emulator

Entra Local runs several ways with **identical behavior and one config/data model** — the only
difference is where the persisted `data/` directory lives (a Docker volume vs. the host working
directory). The quickest start is the **prebuilt Docker image**; you can also run from source or
as a single-file binary. Every target serves HTTPS on `8443` by default, auto-generates and
persists a self-signed certificate, and seeds a deterministic directory on first boot.

### 1. Docker (recommended)

Pull and run the prebuilt image from the GitHub Container Registry — no clone, no toolchain:

```bash
docker pull ghcr.io/cmaneu/entra-local
docker run -p 8443:8443 -v entra-local-data:/app/data ghcr.io/cmaneu/entra-local
# Portal:    https://localhost:8443/
# Health:    https://localhost:8443/health        -> {"status":"ok", ...}
# Discovery: https://localhost:8443/{tenantId}/v2.0/.well-known/openid-configuration
# The image advertises the localhost compat origin by default (ORIGIN_MODE=compat). To use the
# login./portal./graph. subdomains, add `-e ORIGIN_MODE=subdomains` and map the names on your host.
```

The image is a hardened multi-stage build (Node 24 base for the built-in `node:sqlite`
driver), runs as a **non-root** user, and ships only the runtime (compiled server + prebuilt
portal asset + production dependencies — no React/Vite/test toolchain). It declares a
`HEALTHCHECK` that polls `/health` over TLS and a `VOLUME` at `/app/data`. `:latest` tracks the
newest full release; pin a specific version with `ghcr.io/cmaneu/entra-local:<version>`.

- **Persistence:** mount a named volume at **`/app/data`** so the SQLite DB and the
  auto-generated cert (stable fingerprint) survive `docker stop`/`docker start` and upgrades.
- **Port mapping:** the container binds `HOST=0.0.0.0` internally (so the published port is
  reachable from the host) while the advertised issuer/origins default to the **`localhost` compat
  origin** (`ORIGIN_MODE=compat` — a container can't make `*.entra.localhost` resolve on the host,
  and the origin's port follows `PORT`). Map it with `-p 8443:8443` (or `-p <hostPort>:8443`).
- **Config passthrough:** every config key is read from the environment — for example:

  ```bash
  docker run -p 9000:9000 \
    -e PORT=9000 \
    -e TENANT_ID=11111111-1111-1111-1111-111111111111 \
    -e REQUIRE_PASSWORD=true \
    -v entra-local-data:/app/data ghcr.io/cmaneu/entra-local
  ```

- **Fronted differently?** The image advertises `https://localhost:<port>` by default
  (`ORIGIN_MODE=compat`). Switch to the subdomain topology with `-e ORIGIN_MODE=subdomains` (then
  map the names on your host), point individual surfaces with `LOGIN_ORIGIN`/`PORTAL_ORIGIN`/
  `GRAPH_ORIGIN`, or set `PUBLIC_ORIGIN` (and optionally `ISSUER`) so discovery/JWKS/token URLs and
  the token `iss` match what clients actually use — e.g. `-e PUBLIC_ORIGIN=https://entra.localtest.me:8443`.

#### Docker Compose

Drop this into a `docker-compose.yml` next to your project and run `docker compose up`:

```yaml
services:
  entra-local:
    image: ghcr.io/cmaneu/entra-local:latest
    ports:
      - '8443:8443'
    volumes:
      - entra-local-data:/app/data
    # Optional: override any config key via the environment.
    # environment:
    #   PUBLIC_ORIGIN: https://entra.localtest.me:8443
    #   TENANT_ID: 11111111-1111-1111-1111-111111111111
    #   REQUIRE_PASSWORD: 'true'

volumes:
  entra-local-data:
```

> ⚠️ The container binds `0.0.0.0` for host port mapping. This is fine for an **isolated local
> container**, but Entra Local is a dev tool with seeded secrets and an open admin API — never
> publish it on an untrusted network or the public internet.

> 🛠️ **Contributors** can build the image locally instead of pulling it:
> `docker build -t entra-local .` (or `pnpm run docker:build && pnpm run docker:run`).

### 2. Kubernetes (Helm)

Deploy Entra Local into Kubernetes with the OCI Helm chart published to GitHub Packages:

```bash
helm upgrade --install entra-local \
  oci://ghcr.io/cmaneu/entra-local-helm/entra-local \
  --version 0.1.0
```

The chart is documented in [deployment/helm/README.md](deployment/helm/README.md). It exposes
values for the image, replica count, service, ingress, resources, environment variables, and
scheduling options.

### 3. From source (`pnpm start`)

```bash
pnpm install     # install dependencies
pnpm run build   # compile the server (dist/) + build the admin portal (single-file)
pnpm start       # run the built server: node dist/index.js
# Portal:    https://portal.entra.localhost:8443/   (or compat: https://localhost:8443/)
# Health:    https://portal.entra.localhost:8443/health   -> {"status":"ok", ...}
# Discovery: https://login.entra.localhost:8443/{tenantId}/v2.0/.well-known/openid-configuration
# Run `npm start -- hosts --apply` once so the *.entra.localhost names resolve (or use localhost).
```

`pnpm start` runs the **built** server, so run `pnpm run build` first (a guard aborts with a
clear message if `dist/` or the portal bundle is missing). State (the SQLite DB at `DB_PATH`
and the TLS cert/key under `TLS_CERT_DIR`) persists under `./data/` and survives restarts.
For an auto-reloading dev loop instead, use `pnpm run dev`.

### 4. Single-file binary (Node SEA)

Build a **self-contained native executable** that boots the full emulator with **no Node
install, no `npm install`, and no external files** — the compiled server, all production
dependencies, the admin portal, and the version metadata are bundled/embedded into one binary
(built with [Node Single Executable Applications](https://nodejs.org/api/single-executable-applications.html)).
Persistence uses the built-in `node:sqlite`, so there are **no native bindings** to ship.

```bash
pnpm run build       # compile the server + the single-file portal (prerequisite)
pnpm run build:sea   # bundle (esbuild) -> embed assets -> inject the SEA blob (postject)
# -> dist-sea/entra-local       (Linux/macOS)
# -> dist-sea/entra-local.exe   (Windows)
```

Run it like any other binary; it reads the **same** env/config keys as `pnpm start` and writes
the **same** `data/` layout (SQLite DB + auto-generated TLS cert) relative to its working
directory:

```bash
# Linux/macOS
./dist-sea/entra-local
# Windows (PowerShell)
.\dist-sea\entra-local.exe
# override config via env, e.g.:
#   PORT=9000 TENANT_ID=11111111-1111-1111-1111-111111111111 ./dist-sea/entra-local
```

- **Data & cert:** like the other targets, the binary creates `./data/entra-local.db` and a
  persisted self-signed cert under `./data/tls/` on first run (override with `DB_PATH` /
  `TLS_CERT_DIR`).
- **Supported platforms:** Windows, Linux, and macOS (x64/arm64). SEA does **not**
  cross-compile — build the binary **on the OS you intend to run it on**. The binary embeds the
  Node runtime used to build it (must be **≥ 22.5** for `node:sqlite`).
- **Unsigned (dev only):** the produced binary is **not code-signed**, so Windows SmartScreen /
  macOS Gatekeeper may warn on first run (and `postject` prints a benign
  "signature seems corrupted" notice on Windows because it invalidates Node's original
  signature). This is a developer tool — do not redistribute the unsigned binary as a trusted
  release.
- **Smoke-test it:** `pnpm run test:sea` builds the binary and runs an automated check that it
  boots over HTTPS, serves `/health` (with the embedded version), the portal at `/`, and OIDC
  discovery. The same test also runs (gated on the binary existing) in `pnpm test`.

### Published releases

Publishing a GitHub Release runs the [`Release` workflow](.github/workflows/release.yml), which
re-runs the full lint/typecheck/build/test gate and then publishes the distributable artifacts:

- **Single-file binaries** — built per OS (Node SEA does not cross-compile), smoke-tested, and
  attached to the Release as `entra-local-linux-x64`, `entra-local-windows-x64.exe`, and
  `entra-local-macos-arm64`.
- **Docker image** — pushed to the GitHub Container Registry (part of GitHub Packages) at
  `ghcr.io/cmaneu/entra-local`, tagged with the release version (and `latest` for a full,
  non-prerelease Release):

  ```bash
  docker run -p 8443:8443 -v entra-local-data:/app/data ghcr.io/cmaneu/entra-local:latest
  ```

The Release tag is stamped into the artifacts at build time, so the running build reports that
exact version at `/health` — and the portal surfaces it in the top-bar health chip and the
Dashboard "Version" card.

### Local domains

`npm start` and the single-file binary advertise three subdomains of `entra.localhost` by default,
all served on the one `:8443` listener and routed by the `Host` header (the **Docker image** defaults
to the `localhost` compat origin instead — see the note after the table):

| Surface | Origin | Serves |
|---|---|---|
| **Login (STS)** | `https://login.entra.localhost:8443` | discovery, JWKS, authorize, token, devicecode, logout |
| **Portal** | `https://portal.entra.localhost:8443` | admin portal SPA + Admin REST API + `/health` |
| **Graph** | `https://graph.entra.localhost:8443` | Microsoft Graph + OIDC `userinfo` |

`localhost`/`127.0.0.1` stays a **backward-compat** origin that serves every route, so nothing
breaks if you keep using it.

The default is set by **`ORIGIN_MODE`**: `subdomains` for `npm start` / the SEA binary, and `compat`
for the Docker image (a container can't make `*.entra.localhost` resolve on the host, so it advertises
`https://localhost:<port>`). Flip either way with `ORIGIN_MODE=subdomains|compat`.

`*.entra.localhost` does not resolve automatically on every OS (notably Windows), so map the names
to `127.0.0.1` with the built-in `hosts` command — it prints the plan by default and only writes the
hosts file with `--apply` (which usually needs elevation):

```bash
npm start -- hosts                    # print the hosts-file plan
npm start -- hosts --apply            # write the entries (Administrator / sudo)
npm start -- hosts --remove --apply   # remove them again
```

From the single-file binary the same subcommand works directly (`entra-local hosts --apply`). Add
extra apex domains — each gets `login.`/`portal.`/`graph.` subdomains in the wildcard cert **and**
the hosts block — via `LOCAL_DOMAINS=contoso.test,fabrikam.test`, or change the base with
`BASE_DOMAIN`. Prefer to keep everything on one host? Set `ORIGIN_MODE=compat` (the Docker image's
default) to collapse every surface onto `https://localhost:<port>`, set `PUBLIC_ORIGIN` for a custom
single origin, or just use the `localhost` compat origin.

### Certificate trust

The emulator serves HTTPS with an auto-generated, persisted **self-signed wildcard** certificate
(CN=`entra.localhost`, OU=`Entra Local emulator`, SANs for `entra.localhost`, `*.entra.localhost`, `localhost`, `127.0.0.1`,
`::1`, plus any `LOCAL_DOMAINS`), so the same cert covers every subdomain and the loopback compat
origin. Clients must trust it or relax verification **in dev only**:

- **Trust it from the portal (works everywhere, including Docker):** open the portal Dashboard and
  use the **Trust the certificate** section to download the cert and copy a ready-made trust script
  for Windows, macOS, or Linux. The certificate PEM is also exposed at
  `/admin/api/certificate/pem` (metadata at `/admin/api/certificate`).
- **Trust it with the built-in command (recommended for source/binary):** the emulator can tell you
  exactly what to run for your OS — or run it for you:

  ```bash
  pnpm start -- trust            # print the platform trust command + NODE_EXTRA_CA_CERTS hint
  pnpm start -- trust --apply    # actually trust it (may prompt for elevation)
  pnpm start -- untrust --apply  # remove it from the trust store
  pnpm start -- cert-path        # print the path to cert.pem
  pnpm start -- show-cert        # print the path + SHA-256 fingerprint
  ```

  From the single-file binary the same subcommands work directly (`entra-local trust`,
  `entra-local cert-path`, …). By default `trust` only **prints** the command; `--apply` executes it.
- **Trust it manually:** import the cert into your OS/browser trust store. From source it
  is `./data/tls/cert.pem`; from a container, copy it out with
  `docker cp <container>:/app/data/tls/cert.pem ./cert.pem`, then run `trust --apply` (or your OS's
  import step) **on the host** — a container's trust store is not your host's.
- **Bypass it (dev only):** point your client's CA at that `cert.pem`, or set
  `NODE_TLS_REJECT_UNAUTHORIZED=0` for a Node client / `curl --insecure` for quick checks.
  Never disable verification for anything but local development.
- **Bring your own cert:** set `TLS_CERT` + `TLS_KEY` to use a custom pair (both or neither).

### Declarative directory file

Define your own tenant, users, groups and app registrations (fixed ids, scopes, app roles, secrets,
redirect URIs, optional claims) in one JSON file and have the emulator apply it on every start:

```bash
SEED_FILE=./directory.json pnpm start      # or "seedFile" in entra-local.config.json
```

```bash
# Docker: mount the file and point SEED_FILE at it
docker run -p 8443:8443 -v entra-local-data:/app/data \
  -v ./directory.json:/app/seed/directory.json:ro \
  -e SEED_FILE=/app/seed/directory.json \
  ghcr.io/cmaneu/entra-local
```

The file is authoritative for what it declares, entities removed from it are pruned, and entities created
in the portal or by sign-up are left alone. Without `SEED_FILE` nothing changes. The file holds
**plaintext dev credentials**, so use dev values only. Format, semantics and a JSON Schema:
[docs/directory-file.md](docs/directory-file.md) and
[`entra-local.directory.example.json`](entra-local.directory.example.json).

### Point MSAL at the emulator

```jsonc
// Example (@azure/msal-browser) — generated per app in the portal
{
  "auth": {
    "clientId": "<appId from the portal>",
    "authority": "https://login.entra.localhost:8443/11111111-1111-1111-1111-111111111111",
    "knownAuthorities": ["login.entra.localhost:8443"],
    "redirectUri": "https://localhost:3000"
  }
}
```

The portal generates this snippet for each app with the emulator's advertised origins (the login
host for `authority`/`knownAuthorities`, the graph host for Graph calls). On the `localhost` compat
origin the authority is `https://localhost:8443/<tenant>` and `knownAuthorities` is `localhost:8443`.
Run `hosts --apply` (above) so the subdomains resolve, and trust the emulator's self-signed
certificate (or relax cert validation in dev) so MSAL can fetch the discovery document and JWKS over
HTTPS.

## Development

The toolchain and project layout are established by roadmap feature #1
([spec](specs/2026-06-22_01-server-config-tls-foundation.md)). Node **22.13+** and
**[pnpm](https://pnpm.io/) ≥ 9** are required (the persistence layer uses the built-in
`node:sqlite`).

```bash
pnpm install        # install dependencies
pnpm run dev        # run the server with reload (tsx watch)
pnpm run build      # type-check + emit server to dist/ (+ portal placeholder)
pnpm run typecheck  # tsc --noEmit across server + tests
pnpm run lint       # eslint + prettier --check
pnpm test           # unit + integration tests (vitest, in-process, deterministic)
pnpm run test:e2e   # real-MSAL end-to-end suite (starts a real HTTPS server)
pnpm start          # run the built server (node dist/index.js)
```

Configuration is loaded from environment variables → `entra-local.config.json` → built-in
defaults (highest precedence first) and validated on startup; see
[`.env.example`](.env.example) and
[`entra-local.config.example.json`](entra-local.config.example.json) for the full reference.
Invalid config aborts startup with a non-zero exit naming the offending key.

Settings of the opt-in features and of `LOGOUT_REDIRECT`:

| Env var | Config file key | Default | Description |
|---|---|---|---|
| `LOGOUT_REDIRECT` | `logoutRedirect` | `false` | When `true`, `/logout` answers `302` to a validated `post_logout_redirect_uri` (exact match on the client's registered redirect URIs — or any app's, when no client is identified — http/https only, `state` appended) instead of the signed-out page. See [MSAL client configuration](docs/msal-client-config.md#sign-out-and-post_logout_redirect_uri). |
| `REQUIRE_PASSWORD` | `requirePassword` | `false` | When `true`, the sign-in page asks for a password instead of offering the account picker (the seeded users have `Password1!`); sign-up then asks for one too. |
| `SELF_SERVICE_SIGNUP` | `selfServiceSignUp` | `false` | When `true`, the sign-in page offers "No account? Create one" (and `prompt=create`) with a simulated e-mail verification code; also gates native sign-up. Anyone who can reach the port can create accounts. See [Self-service](docs/self-service.md). |
| `PASSWORD_RESET` | `passwordReset` | `false` | **Dev only.** When `true` (needs `REQUIRE_PASSWORD`), the password form offers "Forgot password?"; also gates native password reset. This is account takeover by design. See [Self-service](docs/self-service.md). |
| `SEED_FILE` | `seedFile` | unset | Path to a [directory file](docs/directory-file.md) (apps, users, groups, custom attributes, user flows, identity providers) applied on every start, resolved against the working directory. An empty value counts as unset. |
| `GRAPH_WRITES` | `graphWrites` | `false` | **Dev only.** When `true`, serves Graph user writes (`POST`/`PATCH`/`DELETE` users, `revokeSignInSessions`, `DELETE /directory/deletedItems/{id}`) and `POST /v1.0/$batch`, and the compat host answers `/v1.0/*` as Graph (not the portal SPA). Needs an app-only token, or a delegated one with `User.ReadWrite.All`. See [Microsoft Graph](docs/graph.md). |
| `OTP_SEND_CALLOUT_URL` | `otpSendCallout.url` | unset (off) | **Dev only.** When set, every e-mail one-time code is posted to this endpoint as Entra External ID's OnOtpSend custom authentication extension does, and a failed call issues no code. Needs `OTP_SEND_CALLOUT_RESOURCE`. See [OnOtpSend callout](docs/otp-send-callout.md). |
| `OTP_SEND_CALLOUT_RESOURCE` | `otpSendCallout.resource` | unset | App id (GUID) or app id URI of the receiver's app registration (the token audience); required with the URL. |
| `OTP_SEND_CALLOUT_TIMEOUT_MS` | `otpSendCallout.timeoutMs` | `2000` | Per-attempt timeout of the callout, 200-2000. |
| `OTP_SEND_CALLOUT_MAX_RETRIES` | `otpSendCallout.maxRetries` | `1` | Retries after a timeout, connection error or 5xx, 0-1. |
| `TOKEN_ISSUANCE_CALLOUT_URL` | `tokenIssuanceCallout.url` | unset (off) | **Dev only.** When set, delegated tokens (authorization code, device code, native authentication) are issued after a call to this endpoint as Entra's OnTokenIssuanceStart custom claims provider does, and the returned claims are added to the ID and access tokens; a failed call fails the token request. Needs `TOKEN_ISSUANCE_CALLOUT_RESOURCE`. See [Token issuance callout](docs/token-issuance-callout.md). |
| `TOKEN_ISSUANCE_CALLOUT_RESOURCE` | `tokenIssuanceCallout.resource` | unset | App id (GUID) or app id URI of the receiver's app registration (the token audience); required with the URL. |
| `TOKEN_ISSUANCE_CALLOUT_TIMEOUT_MS` | `tokenIssuanceCallout.timeoutMs` | `2000` | Per-attempt timeout of the callout, 200-2000. |
| `TOKEN_ISSUANCE_CALLOUT_MAX_RETRIES` | `tokenIssuanceCallout.maxRetries` | `1` | Retries after a timeout, connection error or 5xx, 0-1. |
| `TOKEN_ISSUANCE_CALLOUT_APP_IDS` | `tokenIssuanceCallout.appIds` | all apps | Comma-separated client app ids the callout runs for. |
| `ATTRIBUTE_COLLECTION_START_URL` | `attributeCollectionCallout.startUrl` | unset (off) | **Dev only.** OnAttributeCollectionStart endpoint, called before the sign-up attribute page (prefill, block). See [Attribute collection callouts](docs/attribute-collection-callout.md). |
| `ATTRIBUTE_COLLECTION_SUBMIT_URL` | `attributeCollectionCallout.submitUrl` | unset (off) | **Dev only.** OnAttributeCollectionSubmit endpoint, called before the user is created (modify, validation error, block). |
| `ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE` | `attributeCollectionCallout.resource` | unset | App id (GUID) or app id URI of the receiver's app registration; required with either URL. |
| `ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS` | `attributeCollectionCallout.timeoutMs` | `2000` | Per-attempt timeout, 200-2000. |
| `ATTRIBUTE_COLLECTION_CALLOUT_MAX_RETRIES` | `attributeCollectionCallout.maxRetries` | `1` | Retries after a timeout, connection error or 5xx, 0-1. |
| `ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS` | `attributeCollectionCallout.appIds` | all apps | Comma-separated client app ids the callouts run for. |
| `NATIVE_AUTH` | `nativeAuth` | `false` | **Dev only.** When `true`, serves the Entra External ID native authentication API: sign-in (`/initiate`, `/challenge`), sign-up and password reset (under `/signup/v1.0` and `/resetpassword/v1.0`; they also need `SELF_SERVICE_SIGNUP`, and `PASSWORD_RESET` with `REQUIRE_PASSWORD`), and the `password`, `oob` and `continuation_token` grants on `/token`; codes are visible in the log and at `/admin/api/outbox`. See [Native authentication](docs/native-auth.md). |

Source layout: `src/` (server) with `config/` (zod validation), `tls/` (cert generation),
`http/` (routing, path map, error handling); `test/` (`unit/`, `integration/`, `e2e/`,
`helpers/`); `portal/` (admin portal, built in #12). Runtime state (SQLite DB + the persisted
self-signed cert) lives under `data/` (gitignored).

> **Browser e2e (`@azure/msal-browser` via Playwright)** is opt-in behind `E2E_BROWSER=1`, so
> `pnpm run test:e2e` stays green without a browser download. Set it to exercise the real
> interactive sign-in loop end-to-end in a headless browser.

## Documentation

- 🗺️ **[Roadmap](specs/roadmap.md)** — iterations, MVP cut, dependencies, and deferred work.
- 📋 **[Global specification](specs/global-spec.md)** — goals, architecture, API surface,
  token design, data model, configuration, deployment, and acceptance criteria.
- 🔌 **[MSAL client configuration](docs/msal-client-config.md)** — per-platform authority,
  `knownAuthorities`, instance-discovery, and cert-trust settings (including the local-domain origins).
- 🧭 **[External ID](docs/external-id-recipe.md)** — the hub for the opt-in External ID stand-in: what turns it
  on, every setting, and links to the pages below.
- 🗂️ **[Directory file](docs/directory-file.md)** — `SEED_FILE`: tenant, users, groups, apps, custom
  attributes, user flows and identity providers in one JSON file.
- 🆕 **[Self-service sign-up & password reset](docs/self-service.md)** — `SELF_SERVICE_SIGNUP`
  ("No account? Create one", `prompt=create`) and `PASSWORD_RESET` ("Forgot password?"), both with a
  simulated e-mail verification code (off by default; `PASSWORD_RESET` is dev-only account takeover).
- 🔑 **[Native authentication](docs/native-auth.md)** — `NATIVE_AUTH`: sign-in, sign-up and password reset
  through the External ID native API.
- ✏️ **[Microsoft Graph](docs/graph.md)** — endpoints, user writes, `$batch`, `$filter` and directory objects.
- ✉️ **[Sign-in behaviour](docs/sign-in-behaviour.md)** — SSO session, `prompt`, `max_age` and e-mail OTP
  sign-in.
- 🌐 **[Federation](docs/federation.md)** — simulated Google, Facebook, Apple and custom OIDC sign-in.
- 🔐 **[Multifactor authentication](docs/mfa.md)** — e-mail one-time passcode as a second factor.
- 📨 **[OTP send callout](docs/otp-send-callout.md)**, 🧩 **[token issuance callout](docs/token-issuance-callout.md)**
  and 🧾 **[attribute collection callout](docs/attribute-collection-callout.md)** — call your REST endpoint like
  Entra's custom authentication extensions.
- 🎫 **[Token configuration](docs/token-configuration.md)** — optional claims & group claims:
  ID-token vs access-token ownership, supported claims, group overage, and portal steps.
- 🤝 **[Contributing](CONTRIBUTING.md)** — how to propose changes (open an issue first) and the
  project's governance.
- 🧠 **[Decisions](memory/decisions.md)** / **[Conventions](memory/conventions.md)** —
  project memory.

## Project status & roadmap

**Iteration 1 (MVP) is complete** and verified end-to-end against real MSAL clients:
Authorization Code + PKCE sign-in, Client Credentials, Refresh Token, **Device Code**
(RFC 8628), UserInfo/Logout, minimal Graph, the admin REST API + web portal, and all three
run targets (`npm start`, Docker, and the single-file binary). Remaining work tracked in the
[roadmap](specs/roadmap.md): optional password-login enforcement, MSAL sample apps
(JS / React / Node CLI / .NET / Python), and a public developer-documentation pass.
Multi-tenant, OBO, broader Graph, and certificate-based client auth remain deferred. The External ID
iteration (opt-in sign-up, native authentication, callouts, federation, MFA, Graph writes) is described in the
[External ID hub](docs/external-id-recipe.md).

## Security & limitations

Entra Local is a **development tool**, not a secure identity provider. It is **insecure by
design** so it stays easy to run and reset:

- **No authentication on the admin surface** — the portal and the `/admin/api/...` REST API are
  fully open to anyone who can reach the port.
- **Publicly known, seeded credentials** — fixed users, passwords, and app secrets ship in the
  source (listed below) so flows are reproducible in CI.
- **`PASSWORD_RESET=true` is account takeover by design** — when enabled, anyone who can reach the port
  can reset any account's password (the code is shown on the page).
- **Self-signed TLS** — a certificate you must explicitly trust or bypass, in dev only.
- **Signing keys stored unencrypted** on disk, to keep a stable `kid` across restarts.
- **The code outbox is open** — `GET /admin/api/outbox` is unauthenticated and lists every one-time code
  (sign-up, sign-in, reset, MFA) with its address.
- **`NATIVE_AUTH` and `SELF_SERVICE_SIGNUP` let anyone create accounts** — when enabled, anyone who can reach
  the port can sign up and, with the outbox, verify any e-mail address.
- **Callouts send a bearer token and one-time codes to any configured URL** — `OTP_SEND_CALLOUT_URL`,
  `TOKEN_ISSUANCE_CALLOUT_URL` and the `ATTRIBUTE_COLLECTION_*` URLs receive an emulator-signed token (and the
  codes or user attributes); point them only at your own receiver.
- **No Conditional Access, consent, rate limiting, or audit, and only e-mail OTP MFA (opt-in)** — the sign-in
  page even warns end users not to type a real password.
- **A single, auto-consented directory** — every registered app is implicitly trusted.

**Run it on `localhost` only.** Never point a real application or real secrets at it, and never
expose it beyond your machine or an isolated local container.

### Seed data

It ships a deterministic, fixed-GUID seed directory so flows are reproducible in CI:

- Default tenant `11111111-1111-1111-1111-111111111111` (`Entra Local`).
- Users `alice@entralocal.dev` and `bob@entralocal.dev` (both members of the `Engineering` group),
  with the known dev password `Password1!`.
- A public SPA app (`cccccccc-…-0001`, redirect `https://localhost:3000`, scope `access_as_user`)
  and a confidential daemon app (`cccccccc-…-0002`, app role `Tasks.Read.All`) whose client secret
  is the known dev value `daemon-app-secret`.

These credentials are **intentionally public and dev-only**. Passwords and app secrets are stored
hashed (scrypt) at rest, and refresh tokens and device codes are stored hashed (SHA-256) — but
signing keys are persisted unencrypted for a stable `kid`. Reset to a clean seed at any time from
the portal or the admin REST API (`/admin/api/...`).

## Disclaimer

Entra Local is an independent developer tool and is **not** affiliated with, endorsed by, or
supported by Microsoft. "Microsoft Entra ID", "Azure AD", "Microsoft Graph", and "MSAL" are
trademarks of Microsoft. This project emulates publicly documented protocol behavior for
local development and testing only.

## License

[MIT](LICENSE) © Christopher Maneu & Entra Local contributors.
