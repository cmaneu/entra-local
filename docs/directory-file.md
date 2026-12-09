# Declarative directory file (`SEED_FILE`)

Describe your own directory in one JSON file and Entra Local applies it on every start: tenant, users,
groups and app registrations with **fixed ids**, scopes, app roles, secrets, redirect URIs and optional
claims. The admin API generates `appId`s, so this file is the way to get a reproducible directory.

> **Security warning.** The file holds **plaintext dev credentials** (user `password`, app secret `value`).
> Put development values in it only and never reuse a real password or secret. Treat the file as
> non-secret test data: it is meant to be committed next to the project that uses the emulator.

Without `SEED_FILE` nothing changes: the built-in demo directory is seeded as before.

## Enabling it

| Setting     | Value                             |
| ----------- | --------------------------------- |
| Env         | `SEED_FILE=./directory.json`      |
| Config file | `"seedFile": "./directory.json"`  |

The path is resolved against the working directory (like `CONFIG_FILE`). In Docker, mount the file and point
the variable at the container path:

```bash
docker run -p 8443:8443 -v entra-local-data:/app/data \
  -v ./directory.json:/app/seed/directory.json:ro \
  -e SEED_FILE=/app/seed/directory.json \
  ghcr.io/cmaneu/entra-local
```

The Helm chart mounts no volume for such a file, so `SEED_FILE` there needs a custom volume (and mount) added to
the chart.

A complete example is in [`entra-local.directory.example.json`](../entra-local.directory.example.json).
Add `"$schema": "./schemas/directory.v1.schema.json"` for editor completion and validation; the schema is
[`schemas/directory.v1.schema.json`](../schemas/directory.v1.schema.json).

## Format (`version: 1`)

Unknown properties are errors at every level. Ids are GUIDs (stored lower-case).

```jsonc
{
  "$schema": "./schemas/directory.v1.schema.json",
  "version": 1,
  "includeBuiltInSeed": false, // default false
  "tenant": { "id": "…", "displayName": "…" }, // both optional
  "users": [
    {
      "id": "…",
      "userPrincipalName": "ada@example.dev",
      "mail": "ada@example.dev",
      "displayName": "Ada Lovelace",
      "givenName": "Ada",
      "surname": "Lovelace",
      "password": "Password1!",
      "accountEnabled": true,
    },
  ],
  "groups": [{ "id": "…", "displayName": "Operators", "description": "…", "members": ["<user id>"] }],
  "apps": [
    {
      "appId": "…",
      "displayName": "Example API",
      "isConfidential": false,
      "appIdUri": "api://example-api",
      "secrets": [
        { "id": "…", "displayName": "dev secret", "value": "…", "expiresAt": "2030-01-01T00:00:00Z" },
      ],
      "redirectUris": [{ "uri": "myapp://auth", "type": "native" }], // spa | web | native
      "scopes": [
        { "id": "…", "value": "access_as_user", "adminConsentDisplayName": "…", "isEnabled": true },
      ],
      "appRoles": [
        {
          "id": "…",
          "value": "Jobs.Run",
          "displayName": "…",
          "allowedMemberTypes": ["Application"],
          "isEnabled": true,
        },
      ],
      "optionalClaims": { "idToken": [], "accessToken": [{ "name": "email" }] },
      "groupMembershipClaims": "None",
      "groupOverageLimit": 200,
      "requestedAccessTokenVersion": 2,
    },
  ],
}
```

Field names match the admin API and the token-configuration manifest shape
(see [token-configuration.md](token-configuration.md)).

The External ID (CIAM) fields below are optional and additive; `version` stays `1`. See
[External ID directory model](#external-id-directory-model).

- `tenant.id` is optional. If `TENANT_ID` / config `tenantId` are unset, it **supplies the tenant id**, so a
  consumer needs only one copy. If both are set and differ, start-up fails.
- `redirectUris[].uri` may use custom schemes (`myapp://auth`). Redirect URIs match exactly.
- `scopes` require the app to have an `appIdUri`.
- `optionalClaims` entries may name an extension attribute, `extension_<extensionAppIdWithoutDashes>_<Attribute>`, declared at the top level; the claim is then emitted from the user's `customAttributes` (see [token-configuration.md](token-configuration.md#supported-optional-claims)). Other names the emulator does not support produce a warning and are never emitted.
- `requestedAccessTokenVersion` is `1`, `2` or `null` (default: not set). It picks the `aud` of client-credentials access tokens issued for the app: `2` the appId GUID, `1` the requested identifier; unset follows the default of the emulator (requested identifier, or `2` in an External ID directory). See [token-configuration.md](token-configuration.md#access-token-version-and-aud). The token `ver` claim stays `2.0`.
- `secrets[].id`, `scopes[].id` and `appRoles[].id` are optional. When omitted they are derived
  deterministically: the first 16 bytes of SHA-256 of `<appId>:scope:<value>`, `<appId>:role:<value>` or
  `<appId>:secret:<displayName>`, formatted as a GUID. Secret ids never depend on the secret value.
- Unsupported optional claim names are accepted and logged as warnings (stored, never emitted).

### Validation

Checked while loading the configuration; a failure stops start-up with the JSON path of every problem
(for example `SEED_FILE:apps[0].scopes[1].value: duplicate scope value 'x'`). Enforced: unique user ids,
user principal names (case-insensitive), group ids, app ids, `appIdUri`s, per-app scope values, role
values, secret display names and redirect URIs, and explicit child ids across all apps; group members must be users in the file; `appIdUri` is
required when scopes are declared.

## External ID directory model

Optional fields that shape the directory like an Entra External ID tenant. Without them nothing changes.

```jsonc
{
  "tenant": { "domain": "example.onmicrosoft.com" }, // issuer of identities that omit one
  "extensionAppId": "<guid>", // required when customAttributes is not empty
  "customAttributes": [
    { "name": "Company", "dataType": "string" }, // string | boolean | int64
    { "name": "LoyaltyPoints", "dataType": "int64" },
    { "name": "AcceptedTerms", "dataType": "boolean" },
  ],
  "userFlows": [
    {
      "id": "signup-signin", // optional, defaults to displayName
      "displayName": "Sign up and sign in",
      "applications": ["<app id>"], // an app is in at most one flow
      "attributes": ["givenName", "surname", "Company", "AcceptedTerms"],
      "signInMethod": "emailPassword", // optional: emailPassword (default) | emailOtp
      "identityProviders": ["google"], // optional, ids declared in identityProviders below
      "mfa": { "required": true, "methods": ["email"] }, // optional, see mfa.md
    },
  ],
  "identityProviders": [
    {
      "id": "google",
      "type": "google", // google | facebook | apple | oidc
      "profiles": [{ "sub": "g-1", "email": "ada@gmail.test", "givenName": "Ada", "surname": "Lovelace" }],
    },
  ],
  "users": [
    {
      "id": "…",
      "userPrincipalName": "ada@example.dev",
      "identities": [
        { "signInType": "emailAddress", "issuerAssignedId": "ada@example.dev" },
        { "signInType": "userName", "issuer": "example.onmicrosoft.com", "issuerAssignedId": "ada" },
      ],
      "customAttributes": { "Company": "Analytical Engines", "LoyaltyPoints": 42, "AcceptedTerms": true },
    },
  ],
}
```

- **`tenant.domain`** is the default `issuer` of user identities. Without it, `<tenant id>.onmicrosoft.com`.
  Setting it is recommended: identity uniqueness is **per issuer** (an identity without an issuer and one
  that names the default issuer explicitly are the same identity, compared case-insensitively), and an explicit
  domain keeps files readable and independent of the tenant id. If the file has neither `tenant.domain` nor
  `tenant.id`, such a clash is detected when the file is applied and stops start-up.
- **`customAttributes`** declare extension attributes. Names start with a letter (letters, digits, `_`), are
  unique case-insensitively and cannot be `givenName`, `surname` or `displayName`. Their wire (Graph) name is
  `extension_<extensionAppId without dashes>_<Name>`. `int64` values must be integers within the int64 range
  (JSON numbers beyond 2^53 lose precision, so keep them small).
- **`users[].customAttributes`** values must match the declared type; undeclared names are errors.
- **`userFlows`** say which attributes an app collects at sign-up: `givenName`, `surname`, `displayName` or a
  declared custom attribute. **All listed attributes are required** (a required boolean must be `true`); the
  e-mail address is implicit. Applications must be declared in `apps`, and an app is in at most one flow.
  Flows are read from the loaded file at runtime (there are no tables); both hosted
  [sign-up](self-service.md) and native [sign-up](native-auth.md#sign-up) use them to collect the attributes
  and create the user. Native sign-up names custom attributes by their wire name, and an app that is in no
  flow collects `givenName` and `surname`.
- **`userFlows[].signInMethod`** (optional) is how the flow's apps sign in: `emailPassword` (default) or
  `emailOtp`, a passwordless sign-in with an e-mail one-time passcode on the hosted pages and in native
  authentication. See [Sign-in behaviour](sign-in-behaviour.md#email-one-time-passcode-passwordless).
- **`identityProviders`** declare simulated social / federated providers (`google`, `facebook`, `apple`,
  `oidc`) and `userFlows[].identityProviders` lists the ones a flow offers next to the local account. See
  [Federation](federation.md). An `oidc` provider needs an `issuer` (its `idp` claim); the other types have a
  fixed one. A user may carry a `federated` identity (`issuer` required: the provider's `idp` value;
  `issuerAssignedId`: the provider subject) to be recognised on the first federated sign-in.
- **`userFlows[].mfa`** (optional) turns on [multifactor authentication](mfa.md) for the flow's apps:
  `required` (default `true`) and `methods` (default and only value `["email"]`; SMS is not emulated). A
  flow without `mfa` (and an app in no flow) never challenges.
- **`users[].identities`** are sign-in identities (`emailAddress`, `userName` or `federated`). `(issuer, issuerAssignedId)` is
  unique across all users and compared case-insensitively. With `REQUIRE_PASSWORD`, the password forms (sign-in
  and device-code approval) accept the user principal name (case-insensitive; the exact-case match wins) **or**
  any identity's `issuerAssignedId`. The UPN is tried first, so an identity may not equal another user's UPN
  (rejected when the file is loaded).

For a declared user the file is authoritative for identities and custom attributes, like other child
collections: a user that omits them has them removed on the next apply. An identity can move between two
declared users. A declared identity held by a user that was not applied from the file **replaces** that user
(same rule as a user principal name clash). Users never applied from the file keep their identities.

### Graph

`$select` can name `identities` and `extension_<appId>_<Name>` on `/graph/v1.0/users`, `/users/{id}` and
`/me`; they are included only then. The default user shape is unchanged. (`$select` does not otherwise
narrow the response.)

## Semantics

On every start (unless `SEED_ON_START=false`):

1. The built-in demo seed runs only on an **empty database** and only if there is no file or the file sets
   `includeBuiltInSeed: true`.
2. The file is applied in one transaction. It is authoritative for what it declares, **including child
   collections**: redirect URIs, scopes, app roles, secrets and group members of a declared entity are made
   equal to the file. Anything added to a declared app or group in the portal is removed on the next apply.
3. An omitted `password` or secret `value` keeps the stored credential; a present one overwrites it
   (a password you reset in the portal for a file user that declares a `password` reverts on restart).

The admin routes `POST /admin/api/reset` (with `reseed`) and `POST /admin/api/seed`, and `store.reset()`,
re-apply the built-in seed (when allowed) and the file. With a file configured, the seed route always
re-applies it.

### Removal, adoption, conflicts

Entra Local records which users, groups and apps it applied from the file (table `directory_applied`).

- **Removed from the file: pruned.** Entities applied earlier and no longer declared are deleted with
  their dependents (tokens, codes, sessions, memberships, identities, app children).
- **Never applied from the file: never pruned.** Users who signed up, and entities created in the portal,
  stay.
- **Adoption.** An existing row that was not applied from the file but has a declared id is updated to the
  file's values and tracked from then on.
- **Replacement.** A declared user or app that matches a row not applied from the file only on the natural key
  (user principal name, case-insensitive; app `appIdUri`) but has a different id **replaces** that row: it is
  deleted with its dependents (tokens, codes, sessions, memberships, app children) and the declared entity is
  created. This is how a signed-up or portal-made user is turned into the file's user. One info line per
  replacement is logged (kind, key, old and new id). Ids are token `oid`/`aud` values, so tokens of the
  replaced row stop validating against the directory.
- **Adopted rows are pruned later.** Adoption (same id) and replacement make the row a tracked file entity, so it is
  deleted when it later leaves the file, even if it was originally created in the portal or by the built-in seed.
- **Conflicts.** Only two cases remain: an explicit scope, app role or secret `id` already held by another app
  in the database (child ids are global), and a tenant mismatch. Start-up fails (exit code 1) and the admin
  seed/reset routes answer `409`, naming the row and the fix. Seed and reset with a file are atomic, so a
  `409` leaves the database unchanged.
- **Tenant.** A database that already belongs to a different tenant than the configured one fails start-up. The configured spelling is kept as written; a persisted tenant id that differs only in case also fails start-up (set `TENANT_ID` to the persisted spelling).

## Notes for contributors

The tracking table is migration 3 and the CIAM model is migration 4 (`users.custom_attributes`,
`user_identities`, `deleted_items`). `schema_migrations` records each migration's name, and start-up fails with a
clear error when a recorded name differs from the code's (delete the database file at DB_PATH; the directory file
restores its data). Sign-in types are validated in code (`SIGN_IN_TYPES`), not by a CHECK constraint.
