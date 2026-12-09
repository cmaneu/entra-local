# Roadmap: Entra Local

## Goal
A local, MSAL-compatible emulator for Microsoft Entra ID so application developers can build
and test sign-in, token acquisition, and protected-API calls **offline, with no cloud
tenant** and no shared-tenant clutter. See [`specs/global-spec.md`](global-spec.md) for the
full specification.

## Audience
App developers, API developers, and QA/CI engineers building against Microsoft Entra ID
with MSAL.

## Execution Model (for autopilot agents)
This roadmap is built to be executed **feature-by-feature** by coding agents that verify
their own work along the way.

- **One feature at a time, in dependency order.** Don't start a feature until everything in
  its Dependencies column is ✅. Use the dependency column to pick the next ready feature.
- **Per-feature spec first.** Before coding a feature, a spec is written to
  `specs/<yyyy-mm-dd>_<feature>.md` capturing scope (in/out), endpoint/data contracts, and
  the feature's testable acceptance criteria. Implementation detail lives there, not here.
- **Feature #1 establishes the toolchain.** Project scaffolding, `npm` scripts
  (`dev`, `build`, `test`, `test:e2e`, `lint`, `typecheck`), the test harness, and CI land
  in feature #1 so every later feature can be verified the moment it is written.
- **Definition of Done (every feature):**
  1. Per-feature spec exists and is followed.
  2. `npm run lint`, `npm run typecheck`, and `npm run build` are green.
  3. Unit tests added and passing (`npm test`).
  4. Integration tests added for any new HTTP endpoint (request → response + persisted state).
  5. For auth-flow features (#6, #7, #8, #15), an end-to-end test drives the flow with a
     **real MSAL library** — inline test drivers (`msal-browser` headless + `msal-node`) that
     ship in feature #1's harness — against the running emulator, asserting JWKS-verifiable
     tokens. UserInfo and Logout (#9) are asserted within the Authorization Code e2e
     (sign-in → `/userinfo` → sign-out). The Iteration 3 sample apps are an *additional*
     regression surface, **not** a prerequisite for these earlier e2e tests.
  6. The feature's acceptance criteria (from its spec) are demonstrably met.
  7. Roadmap Status updated to ✅.
- **Determinism for CI.** Fixed tenant ID, fixed seed data, ephemeral DB file, and a fixed
  test port so runs are reproducible and parallel-safe.

See [`global-spec.md` §16 Testing & Verification Strategy](global-spec.md#16-testing--verification-strategy)
and [`memory/conventions.md`](../memory/conventions.md) for the concrete layout, commands,
and tooling.

## Iteration 1 (MVP)
**Outcome:** a developer registers an app and user in the portal, signs in from an MSAL app
via Authorization Code + PKCE (and uses Refresh Token / Client Credentials), and the issued
JWTs validate against JWKS *and* are consumable against the emulator's own UserInfo and
minimal Graph endpoints. Runs via `npm start` and Docker.

| # | Feature | Description | UI | Dependencies | Status |
|---|---------|-------------|----|--------------|--------|
| 1 | Server, config & TLS foundation + scaffolding | HTTPS server with auto self-signed cert, config loading/validation, health endpoint; project scaffold with npm scripts (`dev`/`build`/`test`/`test:e2e`/`lint`/`typecheck`), a unit+integration test harness, a real-MSAL e2e harness (incl. headless browser), and CI pipeline | – | – | ✅ |
| 2 | SQLite store, schema & seed | Repository layer, migrations, deterministic seed data | – | 1 | ✅ |
| 3 | Signing keys & JWKS endpoint | Persisted RSA key(s); `/discovery/v2.0/keys` so resource APIs verify tokens | – | 1, 2 | ✅ |
| 4 | OIDC discovery document | `.well-known/openid-configuration` driving MSAL auto-config | – | 1, 3 | ✅ |
| 5 | Token service | Mint/sign/validate ID & access JWTs; claims, lifetimes, code/refresh validation | – | 2, 3 | ✅ |
| 6 | Auth Code + PKCE + interactive sign-in | `/authorize` + `/token` (code grant) with account-picker sign-in page | ✓ | 4, 5 | ✅ |
| 7 | Refresh Token flow | Rotating refresh tokens for silent renewal (`offline_access`) | – | 6 | ✅ |
| 8 | Client Credentials flow | App-only tokens with `roles` for daemon/service apps | – | 5 | ✅ |
| 9 | UserInfo & Logout endpoints | OIDC `userinfo` + front-channel `logout` (advertised by discovery) | – | 5, 6 | ✅ |
| 10 | Minimal Microsoft Graph | Read `/me`, `/users`, `/groups` — proves the access-token mint→consume loop | – | 2, 5 | ✅ |
| 11 | Admin REST API | CRUD for users, groups, apps, secrets, scopes/roles; seed/reset | – | 2 | ✅ |
| 12 | Web portal | Dashboard, users, groups, app registrations, per-app MSAL config snippet | ✓ | 11 | ✅ |
| 13 | MSAL compatibility validation | Real-MSAL e2e for `msal-browser` & `msal-node` (sign-in / silent-refresh / sign-out) **plus** an authority/instance-discovery smoke-test for **MSAL.NET and MSAL Python**; provisions .NET + Python runtimes in CI; documents `protocolMode`/`knownAuthorities` per platform | – | 6, 7, 9 | ✅ |
| 14 | Run targets: `npm start` + Docker | Runnable from source and as a container with persisted volume | – | 1 | ✅ |

## Iteration 2
**Outcome:** complete the remaining flow, realism options, and zero-install distribution —
reaching the full v1.0 acceptance bar in [`global-spec.md` §15](global-spec.md#15-acceptance-criteria-v10-done).

| # | Feature | Description | UI | Dependencies | Status |
|---|---------|-------------|----|--------------|--------|
| 15 | Device Code flow | `/devicecode` + user-code approval page (RFC 8628) for CLI/device apps | ✓ | 5, 6 | ✅ |
| 16 | Optional password login enforcement | `REQUIRE_PASSWORD` username+password login instead of account picker | ✓ | 6 | ⬜ |
| 17 | Single-executable packaging | Self-contained binary bundling runtime, portal assets, migrations | – | 14 | ✅ |
| 25 | Trust-cert CLI command | `trust`/`untrust`/`cert-path`/`show-cert` subcommands to trust the dev cert (print by default, `--apply` to execute); exposed by the SEA binary | – | 1, 14, 17 | ✅ |
| 26 | Local domains (subdomains + wildcard cert + hosts CLI) | Serve the emulator under `*.entra.localhost` with `login.`/`portal.`/`graph.` subdomains on one `:8443` listener routed by `Host` header, a wildcard cert, and a cross-platform `hosts` CLI command; `localhost` stays a compat origin | ✓ | 1, 4, 10, 12, 25 | ⬜ |
| #40 | [Logout redirect (`LOGOUT_REDIRECT`)](2026-12-05_40-external-id-logout-redirect.md) | Opt-in flag: `/logout` answers `302` to a validated `post_logout_redirect_uri` (exact match on the client's redirect URIs, or any app's when no client is identified; http/https only; `state` appended) instead of the signed-out page; default off | – | 9 | ✅ |

## Iteration 3 — Sample applications
**Outcome:** minimal, runnable MSAL sample apps across the major platforms that authenticate
against the emulator out of the box. They double as living documentation and as an
**additional** regression surface for MSAL compatibility (feature #13) — they are *not* a
prerequisite for the Iteration 1-2 e2e tests, which use inline MSAL drivers from feature #1's
harness. All live under a top-level `samples/` folder, each with its own README and a
one-command run.

**Cross-sample conventions (per-feature specs `2026-06-25_18..21,24`):** each sample runs on its
**own port** with its **own seeded redirect URI**; every sample has a **README** covering config,
setup, the one-command run, app registration/port, cert trust, endpoint paths, troubleshooting, and
optional compose; certificate trust is documented in the **README only** (no helper scripts);
**every** sample gets a **CI build/smoke** step; and each sample ships an **optional
`docker-compose.yml`** that launches the emulator (`ghcr.io/cmaneu/entra-local`). Built-in Graph
calls use **Graph-audience** tokens (`User.Read` / `https://graph.microsoft.com/.default`); the
custom `api://.../access_as_user` audience pattern is demonstrated by the full-stack #24 Express
API. Because
deterministic app IDs can only come from seed data (the admin REST API server-generates `appId`),
the samples add a small set of **additive, fixed-GUID seed apps + per-port redirect URIs** to
`src/store/seed.ts` (the only server-side change — no protocol change). Feature **#18 owns** the
shared samples infrastructure (layout, port + app map, seed additions, CI smoke, compose) that the
other sample specs reference.

| # | Feature | Description | UI | Dependencies | Status |
|---|---------|-------------|----|--------------|--------|
| 18 | JS & React SPA samples | Vanilla `msal-browser` SPA + `msal-react` SPA doing Auth Code + PKCE (with silent renewal) | ✓ | 6, 7, 13 | ⬜ |
| 19 | Node samples (`msal-node`) | Confidential web app (auth code), daemon (client credentials), and a **Node.js CLI** (device code) | – | 6, 8, 13, 15 | ⬜ |
| 20 | .NET sample (MSAL.NET) | Console Auth Code sample (`dotnet run`); reuses the .NET toolchain/CI provisioned in #13 | – | 6, 13 | ⬜ |
| 21 | Python sample (MSAL Python) | Console Auth Code sample (`uv run`); reuses the Python toolchain/CI provisioned in #13 | – | 6, 13 | ⬜ |
| 24 | Full-stack SPA + protected API | JS SPA (`msal-browser`) calling a Node/**Express** resource API, **one app registration per tier** (front SPA app + back API app exposing a scope); the API validates the access token (JWKS/`iss`/`aud`/`scp`). Adds two fixed-GUID **seed** apps; no protocol change | ✓ | 3, 6, 7, 13, 18 | ✅ |

## Iteration 4 — Public developer documentation
**Outcome:** published, developer-facing documentation so external developers can adopt the
emulator without reading the internal specs. Docs reference the Iteration 3 samples and
assume Iterations 1-2 are ✅ (every documented endpoint and config option exists).

| # | Feature | Description | UI | Dependencies | Status |
|---|---------|-------------|----|--------------|--------|
| 22 | Getting started & MSAL integration guides | Install/run, trust the cert, and per-platform "point MSAL here" guides (JS, React, Node, .NET, Python) + the full-stack SPA→API walkthrough | ✓ | 18, 19, 20, 21, 24 | ⬜ |
| 23 | API, configuration & troubleshooting reference | Endpoint reference, config/env reference, claims reference, cert-trust troubleshooting, security disclaimer | – | 1, 4, 5, 6, 9, 10, 11, 15 | ⬜ |

## Iteration 5 — External ID parity & tooling
**Outcome:** projects describe their own directory declaratively and reproducibly, and the emulator
covers the Entra External ID (CIAM) journeys needed to stand in for a real tenant in local development.

| # | Feature | Description | UI | Dependencies | Status |
|---|---------|-------------|----|--------------|--------|
| #40 | [Declarative directory file](2026-12-05_40-external-id-directory-seed-file.md) | `SEED_FILE` JSON file (`version: 1`, JSON Schema shipped) declaring tenant, users, groups and app registrations with fixed ids, scopes, app roles, secrets, redirect URIs and optional claims; applied on start and on admin seed/reset, with tracking so entities removed from the file are pruned. | – | 2, 11 | ✅ |
| #40 | [Self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) | `SELF_SERVICE_SIGNUP`: "No account? Create one" + `prompt=create`; e-mail → simulated 6-digit code → profile (+ password) → signed in; default off | ✓ | 6, 16 | ✅ |
| #40 | [Password reset](2026-12-05_40-external-id-password-reset.md) | `PASSWORD_RESET` (with `REQUIRE_PASSWORD`): "Forgot password?" → e-mail → simulated code → new password → signed in; default off; dev-only account-takeover warning | ✓ | 16, [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) | ✅ |
| #40 | [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) | Directory file fields for `tenant.domain`, custom (extension) attributes, user flows and user identities; migration 4 (`custom_attributes`, `user_identities`, `deleted_items`); sign-in by identity; Graph `$select` of `identities` / `extension_*`; shared create-user-from-flow helper. Foundation for native auth. | – | [directory file](2026-12-05_40-external-id-directory-seed-file.md), [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) | ✅ |
| #40 | [Graph user writes](2026-12-05_40-external-id-graph-user-writes.md) | `GRAPH_WRITES`: `POST`/`PATCH`/`DELETE /users`, `DELETE /directory/deletedItems/{id}`, `revokeSignInSessions` and `POST /$batch` (the .NET Graph SDK works, `/v1.0` base URL alias on the compat host); app-only or scoped delegated tokens; Entra-style identity, UPN and password rules; hard delete. | – | 10, [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [Native authentication](2026-12-05_40-external-id-native-auth.md) | `NATIVE_AUTH`: Entra External ID native auth API: `initiate` / `challenge`, sign-up (`/signup/v1.0`) and password reset (`/resetpassword/v1.0`), and the `password` / `oob` / `continuation_token` grants on `/token`; method decided by the account; stateless continuation tokens; async code-delivery seam with an in-memory outbox (`GET /admin/api/outbox`). | – | 7, [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md), [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) | `OTP_SEND_CALLOUT_URL` (+ `OTP_SEND_CALLOUT_RESOURCE`): every e-mail one-time code is posted to a REST endpoint as Entra External ID's OnOtpSend custom authentication extension does (app-only v2 token from the authentication-events service, documented payload, timeout 200-2000 ms, 0-1 retries); a failed call issues no code (native `server_error` 1100001, hosted error page). | – | 5, [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md), [native authentication](2026-12-05_40-external-id-native-auth.md) | ✅ |
| #40 | Migration names | `schema_migrations` records each migration's name and start-up fails with a reset hint when a recorded name differs from the code's, so a database from another lineage is not silently skipped. | – | 2 | ✅ |
| #40 | Access-token version and `aud` | Per-app `requestedAccessTokenVersion` (1, 2, null; migration 5): client-credentials `aud` is the appId GUID for v2 and the requested resource for v1/unset; unset means v2 in an External ID directory. Default output unchanged. | – | 8, [directory file](2026-12-05_40-external-id-directory-seed-file.md) | ✅ |
| #40 | [Extension attributes in tokens](2026-12-08_40-external-id-extension-claims.md) | `extension_<appId>_<Name>` optional claims emit the user's custom attribute values in ID and access tokens. | – | 15, [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [Graph `$filter` on `/users`](2026-12-08_40-external-id-graph-filter.md) | Strict subset (`identities/any`, property `eq`, `startswith`, `extension_*`, `and`/`or`); unsupported filters answer 400 instead of being ignored. | – | 10, [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [Hosted sign-up through user flows](2026-12-08_40-external-id-hosted-signup-user-flows.md) | `prompt=create` sign-up renders the app's user-flow attributes and creates users with the same helper as native sign-up (`emailAddress` identity, custom attributes). | ✓ | [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md), [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [OnTokenIssuanceStart callout](2026-12-08_40-external-id-token-issuance-callout.md) | `TOKEN_ISSUANCE_CALLOUT_URL`: custom claims provider for delegated authorization code, device code and native tokens (not refresh); shared custom-extension caller with OnOtpSend. | – | [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) | ✅ |
| #40 | [Graph directory objects (read)](2026-12-08_40-external-id-graph-directory-reads.md) | `/applications`, `/servicePrincipals` (incl. `(appId='…')`), application `extensionProperties`, `/identity/authenticationEventsFlows`, `/identity/identityProviders`, `/identity/customAuthenticationExtensions`, `/organization`; per-endpoint permissions as Graph documents. | – | 10, [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [External ID authority and discovery](2026-12-08_40-external-id-authority-discovery.md) | Tenant domain and `<label>.onmicrosoft.com` accepted as the tenant segment; ciamlogin.com cloud fields in External ID discovery (values provisional); official native-auth SDK (`@azure/msal-browser` 4.x custom-auth) e2e. | – | [CIAM directory](2026-12-05_40-external-id-ciam-directory.md), [native authentication](2026-12-05_40-external-id-native-auth.md) | ✅ |
| #40 | [Sign-in session parity and e-mail OTP sign-in](2026-12-08_40-external-id-signin-parity-email-otp.md) | SSO session honours `max_age` and `login_hint`; `prompt=none` → `login_required` (AADSTS50058); `auth_time` (migration 8); `userFlows[].signInMethod: emailOtp` passwordless sign-in, hosted and native. | ✓ | 16, [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [Simulated federation](2026-12-08_40-external-id-federation.md) | Directory-file `identityProviders` (Google, Facebook, Apple, custom OIDC) offered per user flow; offline simulated provider page; JIT users with a `federated` identity; `domain_hint`; `idp` claim stored on grants (migration 6); native `redirect` for federated-only users. | ✓ | [CIAM directory](2026-12-05_40-external-id-ciam-directory.md) | ✅ |
| #40 | [Attribute collection callouts](2026-12-08_40-external-id-attribute-collection-callouts.md) | OnAttributeCollectionStart / Submit custom authentication extensions for hosted and native sign-up (prefill, modify, validation error, block page). | – | [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md), [Hosted sign-up through user flows](2026-12-08_40-external-id-hosted-signup-user-flows.md) | ✅ |
| #40 | [Multifactor authentication](2026-12-08_40-external-id-mfa-email-otp.md) | `userFlows[].mfa`: e-mail one-time passcode second factor on hosted sign-in and native auth (`capabilities=mfa_required`, `/introspect`, `mfa_oob`); `amr` claim (migration 7). SMS and method registration not emulated. | ✓ | [CIAM directory](2026-12-05_40-external-id-ciam-directory.md), [native authentication](2026-12-05_40-external-id-native-auth.md) | ✅ |

## Deferred
| Feature | Rationale |
|---------|-----------|
| Multi-tenant directories | Single tenant covers MVP value; multi-tenant is a large surface-area increase (`tid` routing, isolation) |
| On-Behalf-Of (OBO) flow | Niche multi-tier API scenario; not needed to prove core value |
| Broader Graph (group writes, app roles, writes to directory objects; [user writes](2026-12-05_40-external-id-graph-user-writes.md) and [directory object reads](2026-12-08_40-external-id-graph-directory-reads.md) are done) | Read surface (`/me`, `/users`, `/groups`) covers the common post-sign-in case |
| Certificate-based client auth (`private_key_jwt`) | Client-secret auth is sufficient for MVP |
| Signing-key rotation UI | Keys are persisted/stable; manual rotation is a polish feature |
| Consent screen / scope-consent modeling | Local dev tool auto-consents; consent UX adds friction without MVP value |
| Directory export | Exporting the current directory to the [directory file](2026-12-05_40-external-id-directory-seed-file.md) format; import is done by the directory file itself |

## Challenges & Mitigation
| Challenge | Mitigation |
|-----------|------------|
| MSAL custom-authority quirks (`knownAuthorities`, `protocolMode`, issuer matching); MSAL.NET/Python instance discovery may reject the authority | Feature #13 runs real-MSAL e2e for `msal-browser`/`msal-node` **and** an MSAL.NET + MSAL Python authority/instance-discovery smoke-test in CI; document required settings (`protocolMode`/`knownAuthorities`) per platform; pin discovery fields to MSAL expectations |
| Self-signed cert trust friction (MSAL/Node rejects untrusted certs) | Document trust steps; provide HTTP fallback toggle; persist cert for a stable fingerprint |
| Native SQLite in a single executable (native bindings) | Evaluate Node SEA vs `pkg` early; consider `node:sqlite`/`sql.js` fallback for the binary |
| Token/claims parity (`tid`, `oid`, `scp`, `roles`, `ver`) expected by MSAL and resource APIs | Derive claim set from real Entra tokens; add token-validation tests |
| Discovery doc advertising endpoints that 404 if flows are sequenced unevenly | Keep discovery in lockstep with implemented endpoints; UserInfo/Logout/Graph are in the MVP |

## Open Decisions
| Decision | Resolve by |
|----------|------------|
| Single-exe approach: Node SEA vs `pkg` | Before feature #17 |
| Documentation tooling: Docusaurus / VitePress / MkDocs vs plain Markdown | Feature #22 |
| Hosting for published docs (e.g. GitHub Pages) | Feature #22 |
| Exact OIDC discovery field set for cross-platform MSAL (.NET / Python) | Feature #13 |
| Project license (README says TBD) | Before feature #18 (samples bundle/redistribute MSAL libraries); also gates public release |

## Product Decisions
| Decision | Choice | Rationale |
|----------|--------|-----------|
| MVP scope vs global-spec acceptance bar | Device Code (#15) and single-executable (#17) sequenced to Iteration 2; everything else needed for sign-in + token + consume is in Iteration 1 | User chose a focused first ship; Device Code and binary packaging are completeness/distribution, not core to proving the MSAL sign-in loop. Global-spec §15 reconciled to mark those criteria as end-of-Iteration-2 |
| Refresh Token + Client Credentials in MVP | Included in Iteration 1 | Cheap to implement and commonly needed (silent renewal, daemon scenarios) |
| UserInfo, Logout & minimal Graph in MVP | Pulled into Iteration 1 (adversarial review finding) | Discovery advertises userinfo/logout endpoints; access tokens need an in-product consumer to prove value |
| MSAL compatibility as an explicit milestone | Added as feature #13 | MSAL compatibility is the project's #1 goal and highest delivery risk |
| Tenancy | Single tenant for MVP | Simplest mental model; multi-tenant deferred |
| Multi-language sample apps | Iteration 3 under `samples/`: JS (`msal-browser`), React (`msal-react`), Node (`msal-node` web + daemon + **CLI/device-code**), .NET (MSAL.NET), Python (MSAL Python) | Cover the platforms developers actually use; the Node CLI gives Device Code (#15) a living-doc sample. Samples double as living docs and as the real-MSAL e2e/regression fixtures for compatibility (feature #13) |
| Public developer documentation | Iteration 4 | Lowers adoption friction for external developers; sequenced after samples so docs can reference runnable examples |
| Autopilot-ready execution model | Feature #1 scaffolds the test/lint/build toolchain + CI; every feature carries a Definition of Done with unit/integration/e2e gates | Lets coding agents build and verify each feature incrementally without a human in the loop |
