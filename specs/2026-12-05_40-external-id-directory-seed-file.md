# Feature #40 — Declarative directory file (`SEED_FILE`)

- **Roadmap ref:** Iteration 5 — External ID parity & tooling. Replaces the Deferred row "Directory import/export (JSON fixtures)" (import half only; export is out of scope here).
- **Dependencies:** [#2](2026-06-22_02-sqlite-store-schema-seed.md) (store, seed), [#11](2026-06-22_11-admin-rest-api.md) (admin seed/reset routes), [#1](2026-06-22_01-server-config-tls-foundation.md) (config loading), token configuration (optional claims, group claims).
- **Status:** ✅ Done.

---

## Goal / outcome

Let a project describe its own directory (tenant, users, groups, app registrations with **fixed ids**, scopes,
app roles, secrets, redirect URIs, optional claims) in one JSON file, and have Entra Local apply it on every
start. The admin REST API server-generates `appId`s, so before this feature a project could not reproduce a
directory with stable ids; `src/store/seed.ts` only carries the built-in demo directory.

With `SEED_FILE` unset, behaviour is **byte-for-byte unchanged**.

---

## Scope

### In scope

- Config key `seedFile` / env `SEED_FILE` (path, resolved against the working directory like `CONFIG_FILE`).
- File format `version: 1`, validated with zod `.strict()` at every level, plus a shipped JSON Schema
  (`schemas/directory.v1.schema.json`). A top-level `$schema` property is allowed so editors can use it.
- Validation inside `loadConfig`; failures are a `ConfigError` whose issue keys name the JSON path
  (`SEED_FILE:apps[0].scopes[1].value`).
- Declarative apply on start (and on admin seed/reset) with the semantics below, in one transaction.
- An additive migration with a tracking table of file-applied entities, used to prune entities removed from the
  file and to adopt matching rows.
- `docs/directory-file.md`, an example file, config/env examples, README section, `memory/decisions.md` entry.

### Out of scope

- Export of the current directory to this format (a possible follow-up).
- Multiple tenants, `version` values other than `1`.
- Watching the file for changes at runtime (apply happens at start and on admin seed/reset).
- Any change to protocol behaviour, token claims or discovery.
- Edits to `src/store/seed.ts` and `src/store/reset.ts`. The file is composed in
  `src/store/store.ts` and the new `src/store/directory.ts`.

---

## File format (version 1)

```jsonc
{
  "$schema": "./schemas/directory.v1.schema.json",
  "version": 1,
  "includeBuiltInSeed": false,
  "tenant": { "id": "…", "displayName": "…" },
  "users": [{ "id", "userPrincipalName", "mail?", "displayName", "givenName?", "surname?", "password?", "accountEnabled?" }],
  "groups": [{ "id", "displayName", "description?", "members": ["<user id>"] }],
  "apps": [{
    "appId", "displayName", "isConfidential?", "appIdUri?",
    "secrets": [{ "id?", "displayName", "value?", "expiresAt?" }],
    "redirectUris": [{ "uri", "type": "spa|web|native" }],
    "scopes": [{ "id?", "value", "adminConsentDisplayName?", "isEnabled?" }],
    "appRoles": [{ "id?", "value", "displayName", "allowedMemberTypes", "isEnabled?" }],
    "optionalClaims": { "idToken": [], "accessToken": [] },
    "groupMembershipClaims?", "groupOverageLimit?", "requestedAccessTokenVersion?": 1|2|null
  }]
}
```

Field names mirror the store types (`src/store/types.ts`) and the admin DTOs. Notes:

- `tenant.id` is optional. When `TENANT_ID` / config `tenantId` are unset, `tenant.id` supplies the tenant id
  (so a consumer keeps one copy). When both are set and differ, `loadConfig` fails.
- Ids (`users[].id`, `groups[].id`, `apps[].appId`, explicit child `id`s) are GUIDs and are lower-cased.
- `redirectUris[].uri` may use custom schemes (`myapp://auth`).
- `scopes` require `appIdUri` on the app. `allowedMemberTypes` is `["User"]`, `["Application"]` or both.
- `expiresAt` is an ISO-8601 date-time.
- `optionalClaims` entries have the admin-API shape (`name`, `essential?`, `source?`, `additionalProperties?`).
  Names Entra Local does not support are accepted and reported as warnings (stored, never emitted).
- `requestedAccessTokenVersion` accepts `1`, `2` or `null` and is stored (migration 5, `access_token_version`); see [client credentials](2026-06-22_08-client-credentials.md).
- The file holds **plaintext dev credentials** (`password`, secret `value`). It must contain dev values only.

### Deterministic child ids

When a scope, app role or secret has no `id`, it gets a GUID derived from SHA-256:

| Child | Hash input |
|---|---|
| scope | `<appId>:scope:<value>` |
| app role | `<appId>:role:<value>` |
| secret | `<appId>:secret:<displayName>` |

The secret **value is never an input**. Hash bytes 0–15 are formatted as a GUID (version/variant bits set).

### Validation (all in `loadConfig`)

Unique: user ids, UPNs (case-insensitive), group ids, appIds, `appIdUri` (case-insensitive), per app: scope
values, role values, secret display names, redirect URIs, child ids. Group members must reference users in the
file. `appIdUri` is required when scopes are declared. Explicit child ids are unique across all apps (per kind). Unknown properties anywhere are errors.

---

## Apply semantics

On every start unless `SEED_ON_START=false`:

1. **Built-in seed** runs only on an empty database (no tenant row) **and** only when no file is configured or
   the file sets `includeBuiltInSeed: true`.
2. **The file is applied** in one transaction. It is authoritative for the entities it declares, including their
   child collections (redirect URIs, scopes, app roles, secrets, group members are reconciled to exactly the file).
3. An omitted `password` / secret `value` keeps the existing hash; a present one is verified against the stored
   hash and only rewritten when it differs.

`store.reset()` and the admin routes `POST /admin/api/reset {reseed:true}` and `POST /admin/api/seed`
re-apply the built-in seed (when allowed) and the file. With a file configured, `POST /admin/api/seed` always
re-applies it (`force` has no further effect).

### Tracking, pruning and adoption

Migration `003` adds `directory_applied (kind, id, applied_at)`, primary key `(kind, id)`, `kind` in
`user | group | app`. Every declared top-level entity is recorded on apply.

- **Prune:** entities recorded earlier but no longer declared are deleted, together with their dependents
  (authorization codes, refresh tokens, device codes, sessions, memberships, app children). Entities never
  applied from the file (created in the portal, self-signed-up) are never pruned. Pruning runs before the upsert
  so a changed id for the same UPN / `appIdUri` can be re-created.
- **Adopt:** an existing row that was not applied from the file but has the declared id is updated to the file's
  values and recorded.
- **Replace on natural-key clash:** a declared entity that matches a row *not applied from the file* only on the
  natural key (user UPN, case-insensitive; app `appIdUri`) but has a different id **replaces** that row: the
  row is deleted with its dependents (authorization codes, refresh tokens, device codes, sessions, group
  memberships; for apps also redirect URIs, secrets, scopes, roles) in the same transaction, then the declared
  entity is created and tracked. One info line per replacement is logged (kind, key, old id, new id; no
  credentials). A row whose id the file also declares is never a clash: it is reconciled by its own entry, so a
  UPN or `appIdUri` may move between two declared entities in one apply.
- **Adopted rows are pruned later:** an adopted row (portal-created or built-in) is tracked like any other file
  entity, so it is deleted when it later leaves the file.
- **Remaining conflicts** (`DirectoryConflictError`: exit code 1 at start-up, **409** `conflict` from the admin
  routes, naming the row and the fix): an explicit scope / role / secret id already held by another app in the
  database (child ids are global primary keys), and a tenant mismatch (below). Seed/reset with a file are atomic:
  built-in seed, clearing tracking and applying the file run in one transaction, so a 409 leaves the database as
  it was.
- A persisted database whose tenant row differs from the configured tenant fails start-up with a clear message
  (only checked when a file is configured; without one behaviour is unchanged).

---

## Implementation approach

- `src/config/directoryFile.ts`: zod schemas, normalisation (lower-case ids, deterministic child ids, ISO →
  epoch seconds), cross-field validation, warnings. Exposes `parseDirectory(raw, path)` and
  `loadDirectoryFile(path)`.
- `src/config/{schema,loadConfig,defaults}.ts`: `seedFile` key + `SEED_FILE` env; `Config.seedFile` and
  `Config.directory` (the parsed file); `tenant.id` resolution.
- `src/store/migrations/migration-003-directory-applied.ts`: tracking table (version 3).
- `src/store/directory.ts`: `applyDirectory`, prune, adopt, `DirectoryConflictError`, tenant check.
- `src/store/store.ts` / `src/store/plugin.ts`: compose built-in seed + file for start, `seed()` and `reset()`.
- `src/admin/routes.system.ts`: re-apply file, map `DirectoryConflictError` to 409.
- `schemas/directory.v1.schema.json`: handwritten JSON Schema, kept in step with the zod schema by a unit test.

---

## Tests

- **Unit:** schema (strictness, GUIDs, URIs, uniqueness, members, `appIdUri` rule, version, warnings),
  deterministic ids (stable, value-independent), `loadConfig` (`SEED_FILE`, `tenant.id`, mismatch, JSON path in
  errors), JSON Schema agrees with zod on the example file and on invalid variants, apply (create, idempotent
  second run, child reconciliation, password/secret keep vs overwrite, prune with dependents, adopt, replace,
  natural keys moving between declared entities, child-id clashes, device-code deletion on prune, portal entities
  untouched, tenant mismatch and case).
- **Integration:** boot with a file (no built-in seed, tenant from file), restart with edits including removal
  (pruned) while a signed-up/portal entity survives, reset and admin seed re-apply (atomic), replacement of a clashing row, exit code 1 and 409 on a child-id clash,
  auth code flow for a file-declared native app with `myapp://auth`, access token for a file-declared API carries
  `email`/`given_name`/`family_name`, client-credentials with a file-declared secret and app role.
- Existing tests are untouched and stay green.

---

## Testable acceptance criteria

1. With `SEED_FILE` unset the server, seed and all existing tests behave exactly as before.
2. A valid file boots without the built-in seed (unless `includeBuiltInSeed`) and exposes exactly the declared directory with the declared ids.
3. An invalid file aborts start-up with a `ConfigError` naming the JSON path of each problem.
4. Re-applying the same file changes nothing (ids, hashes of unchanged credentials, row counts).
5. Editing the file updates declared entities and their child collections; removing an entity prunes it and its dependents; entities not applied from the file survive.
6. `tenant.id` is used as the tenant id when no explicit tenant is configured; a mismatch fails.
7. Reset and admin seed re-apply the file atomically; a row matching a declared entity only on its natural key is replaced; the remaining conflicts return 409 from the routes and exit code 1 at start-up.
8. Authorization code (native custom-scheme redirect), access-token optional claims and client credentials work against file-declared apps.
9. `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` are green.
