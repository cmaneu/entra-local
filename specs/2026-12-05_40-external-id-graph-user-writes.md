# Feature #40 — Microsoft Graph user writes

- **Roadmap ref:** Iteration 5 — External ID parity & tooling.
- **Dependencies:** [#10](2026-06-22_10-minimal-graph.md) (Graph reads, token validation),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (identities, custom attributes, `deleted_items`).
- **Status:** ✅ Complete.

> A service that provisions External ID users calls Microsoft Graph with an app-only token: it creates
> users in batches, deletes them (and removes them from the deleted items), disables them and revokes
> their sessions. This feature adds those writes behind a flag so such a service can run against the
> emulator with the stock Graph SDK. Entries marked **(P)** are provisional guesses to be replaced from
> golden fixtures recorded against a real tenant; they live in `GraphMessages` (`src/graph/errors.ts`).

---

## Goal / outcome

With `GRAPH_WRITES=true`, the Graph surface accepts user writes, answered like Entra: create, update,
delete, permanent delete from the deleted items, `revokeSignInSessions` and JSON batching (`$batch`).
The Microsoft Graph .NET SDK 6.x (Microsoft.Graph 6.5.0, Azure.Identity 1.21.0) works against it,
including its batch serializer (see [the base URL quirk](#base-url-and-the-sdk-batch-quirk)).

## Flag and scope

- `GRAPH_WRITES` / `graphWrites`, default `false`. Off: the write routes are not registered (JSON 404 as
  before), the compat host does not answer `/v1.0/*` (it stays the portal SPA), and nothing else changes.
  The only additive change that applies with the flag off is `innerError` in Graph error bodies (below).
- On: the routes below are registered under `/graph/v1.0`; the compat host (`localhost`, `127.0.0.1` and a
  collapsed `PUBLIC_ORIGIN`) also answers `/v1.0/*` as an alias of `/graph/v1.0/*`. `/oidc` is not aliased
  and the dedicated graph host is unchanged.
- Out of scope: groups writes, app roles, `GET /directory/deletedItems`, restore, `$filter` on writes,
  `dependsOn`-less parallelism (batches run sequentially).

## Authorization

A valid Graph-audience token is required (`401 InvalidAuthenticationToken`, as for reads). Then:

- **App-only tokens** (no `oid`) may write: the emulator issues no app roles, so possession of an
  app-only Graph token stands for the application permission.
- **Delegated tokens** need `User.ReadWrite.All`, `Directory.ReadWrite.All` or `Directory.AccessAsUser.All`
  in `scp` (**P** list); otherwise `403 Authorization_RequestDenied`
  "Insufficient privileges to complete the operation." Every signed-in user gets a Graph-audience
  delegated token by default, so "any Graph token may write" would let any end user delete accounts.
- `$batch` only authenticates; each inner request checks its own authorization.

## Endpoints

| Endpoint | Success | Errors |
|---|---|---|
| `POST /v1.0/users` | `201` user JSON (`@odata.context` `users/$entity`, GUID `id`; shape **P**) | `400 Request_BadRequest` (conflict, complexity, invalid, required, unknown, empty), `400 BadRequest` (invalid JSON, **P**), `401`, `403` |
| `PATCH /v1.0/users/{id or UPN}` | `204` | `400`, `404 Request_ResourceNotFound`, `401`, `403` |
| `DELETE /v1.0/users/{id or UPN}` | `204`, recorded in `deleted_items` | `404`, `401`, `403` |
| `DELETE /v1.0/directory/deletedItems/{id}` | `204` | `404` (also for a live user id), `401`, `403` |
| `POST /v1.0/users/{id}/revokeSignInSessions` | `200` `{"@odata.context": …#Edm.Boolean, "value": true}`, no body needed | `404`, `401`, `403` |
| `POST /v1.0/$batch` | `200` `{"responses": […]}` | `400 BadRequest` envelope, `401`; per request `400`, `424`, `500` |

## Mapping rules

- **Identities:** `signInType` is `emailAddress` or `userName`; `issuer` (up to 512 characters) is required
  and stored verbatim; `issuerAssignedId` is up to 64 characters. An `emailAddress` must be an e-mail
  address and is lower-cased. A `userName` starts with a letter or digit and contains only letters, digits,
  `-` and `_`.
- **UPN:** the given `userPrincipalName`, else `<objectId>@<tenant default domain>` (`tenant.domain` of the
  directory file, else `<tenantId>.onmicrosoft.com`). A body with neither a UPN nor an identity is a
  required-value error for `userPrincipalName`.
- **Uniqueness:** each identity is unique per `(issuer, issuerAssignedId)`, case-insensitively (also
  within one body) → `identities`; the UPN is unique on its own → `userPrincipalName`; `mail` must not be
  the UPN or `mail` of another user → `proxyAddresses`. The conflict message is
  `Another object with the same value for property <property> already exists.` (prefix exact, `400
  Request_BadRequest`).
- **Password:** `passwordProfile.password` must satisfy the password policy (the shared policy: 8-256 characters, at least 3 of 4 character classes),
  else `The specified password does not comply with password complexity requirements. Please provide a
  different password.` (exact). `forceChangePasswordNextSignIn(WithMfa)` and `passwordPolicies` are
  type-checked and ignored. No `passwordProfile` creates a user without a password. On PATCH a profile
  without a password (only the force-change flags) leaves the password unchanged; on POST it is a 400.
- **Extensions:** `extension_<extensionAppId>_<Name>` must be declared in the directory file, else
  `400` unknown property (**P** text). Values must have the declared JSON type (string, boolean, int64 =
  JSON integer in range); no coercion from strings (**P** text). `null` is ignored on POST and clears the
  attribute on PATCH; PATCH merges the others.
- **Defaults:** `accountEnabled` defaults to `true`; `displayName` is required; empty `mail` on POST is
  null. `PATCH mail: null` (or empty) is a `400` (**P** text): Entra does not allow clearing `mail`.
- **Ignored:** properties the emulator does not store (POST and PATCH). `@odata.type`, if present, must be
  `#microsoft.graph.user` (`#` optional, any case).
- **Delete:** hard delete of the user and its grants plus a `deleted_items` row, in one transaction.
- **revokeSignInSessions:** revokes every refresh token and deletes the SSO sessions of the user; access
  tokens stay valid until they expire.

## Batch semantics

- 1 to 20 requests; ids are non-empty strings, unique case-insensitively (a duplicate fails the whole batch
  with `400`); method `GET`, `POST`, `PATCH`, `PUT` or `DELETE`.
- `url` is relative to the Graph base (leading `/` optional) and is rewritten to `/graph/v1.0<path>`. It
  must not be absolute, contain dot segments, a nested `$batch`, or `/v1.0/` (per request `400`; the last
  with a message that names the base URL problem). Backslashes and control characters (tab, CR, LF, DEL)
  are rejected outright, and the URL is normalised the way the router does and must stay under
  `/graph/v1.0/`.
- `dependsOn` may name any id of the batch, earlier or later; an unknown id or a cycle fails the whole batch
  with `400` (**P** text). Requests run sequentially in dependency order (otherwise batch order); a request
  whose dependency failed (status ≥ 300) answers `424 FailedDependency` with a body (**P**). Responses are
  always returned in the order of the requests.
- A request with a `body` needs `headers` with `Content-Type: application/json`, else that request is `400`
  (**P** text); a body that is not a JSON object or array is `400`.
- Inner requests are replayed through the application with the outer `Authorization`, `host` and
  `client-request-id`; the step's own headers are ignored (the SDK sends `Authorization`, `Accept`,
  `Content-Type` and a possibly stale `Content-Length`).
- Always `200` with `{"responses":[{id,status,headers,body?}]}`; ids are strings, header values are
  strings, `headers` is `{"Content-Type":"application/json"}` only with a body, a `204` has no body, and
  every failed response has a body (the SDK needs it).

### Base URL and the SDK batch quirk

The Graph .NET SDK's batch serializer drops the first five characters of the base path (it assumes
`/v1.0`). The base URL must therefore have `/v1.0` as its **first** path segment: `https://localhost:<port>/v1.0`
(the compat alias). With `/graph/v1.0` every step URL becomes `h/v1.0/...` and the step answers 404, which
looks like "already deleted". The batch handler rejects such step URLs with a `400` that names the problem.

## Errors

Graph errors have the shape `{"error":{"code","message","innerError":{"date","request-id","client-request-id"}}}`;
`date` is UTC `YYYY-MM-DDTHH:mm:ss`, `request-id` a fresh GUID, `client-request-id` echoes the request header
or equals `request-id`. This also applies to the existing read errors (additive). In the writes context
Fastify errors below 500 keep their own status (400 for malformed JSON, 413 too large, 415 unsupported
media type) with code `BadRequest` (**P**) and the Fastify message; others are `500 UnknownError`.

## Known differences from Entra

- Delete is hard: the identities and UPN are free again at once (Entra soft-deletes for 30 days); there is
  no restore and no `GET /directory/deletedItems`. Seed users return on restart.
- The password rule is the shared policy (`passwordPolicy.ts`), the same as native and hosted; every reason maps to the one complexity message.
- Batches run sequentially; the 424 body and several messages are **P**.
- Access tokens survive `revokeSignInSessions`, and so do stateless native-auth continuation tokens;
  refresh tokens, SSO sessions and outstanding authorization and device codes are removed.
- Sign-in by name resolves the UPN first, then the oldest identity of any issuer. A Graph-created identity
  equal to another user's UPN (allowed, G2), or one value under two issuers, therefore cannot be used to
  sign in as its owner.
- The delegated scope rule only stops default tokens: apps are auto-consented, so any public client can
  request `User.ReadWrite.All`. It is not a security boundary; the feature is development-only.
- `DELETE /directory/deletedItems/{id}` answers 404 for an id that a live user holds (a seed user back after
  a restart) and drops the stale row.
- `int64` values beyond 2^53 lose precision (JSON numbers).
- The POST response shape is **P** (consumers read `id`).

## Acceptance

`test/unit/graph-user-writes.test.ts`, `test/unit/graph-batch.test.ts`, `test/unit/host-routing.test.ts`,
`test/integration/graph-writes.test.ts`, `test/integration/graph-batch.test.ts` (consumer request sequences
replayed) and the real SDK smoke test `test/e2e/graph-sdk-compat.e2e.ts` (skips without `dotnet`; prints
`GRAPH_SDK_SMOKE: PASS`).
