# Feature #40 — CIAM directory model

- **Roadmap ref:** Iteration 5 — External ID parity & tooling.
- **Dependencies:** [directory file](2026-12-05_40-external-id-directory-seed-file.md) (directory file and its tracking),
  [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) (sign-up path that stays as it is), [#16](roadmap.md)
  (`REQUIRE_PASSWORD`).
- **Status:** ✅ Complete.

> Microsoft Entra External ID (CIAM) users have sign-in **identities** (an e-mail address or a user name),
> tenant-declared **custom attributes** (`extension_<appId>_<Name>`) and **user flows** that say which
> attributes an app collects at sign-up. This feature adds that data model to the directory and the file
> that describes it. It is the foundation for native authentication, Graph user writes and the OTP callout,
> which build on it; on its own it adds no endpoint and no environment flag.

---

## Goal / outcome

A directory file can declare a tenant domain, custom attributes, user flows and per-user identities and
attribute values. They are stored, applied with the file's usual track-and-prune semantics, usable for
password sign-in (by user name), and readable through Graph `$select`. A shared helper can create a user
from the attributes a flow collects.

## Scope

### In scope

- Migration 004 (additive): `users.custom_attributes`, `user_identities`, `deleted_items`.
- Directory file (still `version: 1`, all new fields optional): zod schema, JSON Schema, example, docs.
- `src/identity/userFlows.ts`: `flowForApp`, `extensionName` / `parseExtensionName`, `validateAttributes`,
  `createUserFromFlow`.
- Store: `User.customAttributes`, `UserIdentity`, users repository identity methods, `deletedItems`
  repository, `store.deleteUserCascade`.
- Password sign-in resolves the user with `findBySignInName`; Graph `$select` of `identities` and
  `extension_*`.
- The admin `DELETE /admin/api/users/:id` uses `store.deleteUserCascade` (it previously failed with a foreign
  key error for a user holding refresh tokens, authorization codes or device codes).

### Out of scope

- Native authentication, Graph user writes, restore / permanent delete of deleted items, OTP callout (later
  branches; `deleted_items` only exists here).
- Using identities in the account picker or the self-service pages (they keep UPN / mail matching). The
  device-code approval password form does use them.
- Narrowing Graph responses by `$select` in general.

## Contract

### Schema (migration 004)

| Object | Definition |
|---|---|
| `users.custom_attributes` | `TEXT`, nullable JSON object keyed by short attribute name; `NULL` = none |
| `user_identities` | `user_id` (FK → `users`, `ON DELETE CASCADE`), `sign_in_type` (`emailAddress` \| `userName`), `issuer`, `issuer_assigned_id`; `UNIQUE (issuer, issuer_assigned_id)`; both text columns `COLLATE NOCASE` |
| `deleted_items` | `id` (PK), `kind`, `deleted_at` — no display name or UPN |

### Directory file (additive, `version: 1`)

See [docs/directory-file.md](../docs/directory-file.md#external-id-directory-model). Validation at load:
`extensionAppId` required with `customAttributes`; unique, non-built-in attribute names; flow applications
declared in `apps` and each app in at most one flow; flow attributes are built-ins or declared; identities unique
(issuer defaults to `tenant.domain`, case-insensitive); user attribute values match declared types
(`int64`: integer within the int64 range).

### Apply semantics

The file is authoritative for a declared user's identities and attributes (a user that omits them loses them).
Identities that change are removed first and re-added, so an identity can move between declared users. A
declared identity held by a user not applied from the file replaces that user (as for a UPN clash). Prune
removes identities with the user (cascade).

### Runtime

- `findBySignInName(name)`: UPN first (case-insensitive, an exact-case match wins), then any identity's
  `issuerAssignedId`, case-insensitively. `findByEmail(email)`: UPN or `mail`, case-insensitively.
- `createUserFromFlow(store, config, flow, { email, attributes, password? })`: validates, then in one
  transaction creates the user (UPN = mail = lower-cased e-mail; custom attributes; built-ins) and an
  `emailAddress` identity (issuer = `tenant.domain`, else `<tenantId>.onmicrosoft.com`). Throws
  `InvalidEmailError`, `UserFlowAttributesError` (`invalid`, `missing`) or `UserAlreadyExistsError` (precheck
  on UPN, `mail` and identities in any case, plus the UNIQUE violation mapped by SQLite error code 2067, so a
  replayed final step is not a 500).
- `validateAttributes(flow, values)`: every flow attribute is required; a required boolean must be `true`;
  types are checked; attributes the flow does not collect are `invalid`.
- Graph: `identities` and `extension_<appId>_<Name>` only when `$select` names them.

## Known differences and follow-ups

- `int64` values are JSON numbers: integers beyond 2^53 lose precision, and the exact int64 maximum cannot be
  written; keep values small.
- `$select` adds `identities` / `extension_*` but does not narrow the rest of the response.
- Graph returns `identities: []` for a user without identities; External ID always includes a
  `userPrincipalName` identity as well.
- An identity change that is only in letter case (`Ada` → `ada`) does not rewrite the stored value, because
  identities are compared case-insensitively; Graph shows the old casing.
- `deleted_items` has no writer yet (Graph deletes will record into it).
- A file identity may not equal another user's UPN (rejected at load). A UPN created outside the file (admin
  API, future Graph writes, hosted sign-up) that equals a file user's identity hides that identity, because the
  UPN is resolved first; apply does not detect UPN-versus-identity clashes for users that are not in the file.
  (A declared identity held by another user's *identity* still replaces that non-file user.)
- SQLite `lower()` and `COLLATE NOCASE` fold ASCII letters only, while `createUserFromFlow` lower-cases in
  JavaScript, so non-ASCII case variants (`Ünal@x.dev` versus `ünal@x.dev`) are not recognised as the same
  address by the duplicate check.

## Acceptance criteria

1. Migration 004 upgrades a version-3 database in place and is idempotent; existing users read with empty
   attributes and no identities.
2. The example file (with the new fields) parses in zod and validates against the JSON Schema; the two agree on
   the new invalid cases; type errors, an app in two flows and a missing `extensionAppId` are rejected with the
   JSON path.
3. Applying the file stores identities and attributes; edits, removals and pruning are reflected on restart;
   non-file users keep theirs.
4. Identity uniqueness is case-insensitive per issuer; `findBySignInName` prefers the exact UPN.
5. Password sign-in succeeds with a `userName` identity (any case) and still rejects wrong passwords and
   disabled users.
6. Graph default user shape is unchanged; `$select` adds `identities` / selected `extension_*` properties.
7. `deleteUserCascade` removes a user holding grants; the admin delete route returns 204 for such a user and
   its refresh token then fails.
8. `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm test:e2e` are green.
