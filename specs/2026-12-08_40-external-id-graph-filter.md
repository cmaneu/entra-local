# Feature #40 — Graph `$filter` on `GET /users`

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Graph `$filter` on `/users`" in [roadmap](roadmap.md).
- **Dependencies:** [#10](2026-06-22_10-minimal-graph.md) (Graph reads),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (identities, custom attributes).
- **Status:** ✅ Implemented.

> Provisioning code finds a user by sign-in identity with `GET /users?$filter=identities/any(...)`. A server that
> ignores `$filter` returns every user and the caller picks the wrong one. This feature adds a small, strict subset
> and rejects everything else. User documentation: [`docs/graph.md`](../docs/graph.md#filtering-users).

---

## Scope

### In scope

- Parser and evaluator in `src/graph/filter.ts`; wiring in the `/users` list handler (`src/graph/handlers.ts`).
- Supported forms:

  | Form | Example |
  |---|---|
  | Identity | `identities/any(c:c/issuerAssignedId eq 'a@b.com' and c/issuer eq 'contoso.onmicrosoft.com')`; `c/signInType` also accepted; any variable name; `issuer` optional; terms in either order, all on the same identity |
  | Property equality | `id`, `mail`, `userPrincipalName`, `displayName`, `givenName`, `surname` with `eq '<string>'` |
  | Enabled flag | `accountEnabled eq true` / `false` |
  | Custom attribute | `extension_<appId>_<Name> eq <string, number, true or false>` for a declared attribute |
  | Prefix | `startswith(<prop>,'<value>')` for `displayName`, `mail`, `userPrincipalName`, `givenName`, `surname` |
  | Combination | `and`, `or`, parentheses |

- Strings are single-quoted, `''` is a quote; string comparison ignores case; keywords and property names are
  case-insensitive.
- Filtering happens in memory **before** paging; `@odata.nextLink` carries the filter so `$top` pages stay stable.
- Works on `/graph/v1.0/users` and the compat `/v1.0/users` alias.

### Out of scope

- `$count`, `ConsistencyLevel`, `$search`, `$orderby`, `not`, `ne`, `gt`/`ge`/`lt`/`le`, `in`, `has`, `contains`,
  `endswith`, lambda `all`, filters on other collections.

## Error cases

| Input | Status | Graph error `code` | `message` |
|---|---|---|---|
| Property, function or operator outside the subset (including the known operators above, an undeclared extension, a prototype member such as `constructor`) | 400 | `Request_UnsupportedQuery` | `Unsupported Query.` |
| Malformed text (unterminated string, unbalanced parenthesis, trailing input) | 400 | `BadRequest` | `Invalid filter clause: <detail>` |

An empty `$filter` is ignored. Errors use the Graph error envelope with `innerError`.

## Acceptance criteria

1. An identity filter returns exactly the matching user; no match returns an empty `value`.
2. Property equality, `accountEnabled`, extension attributes of each type and `startswith` filter as listed; string
   comparisons ignore case.
3. `and`, `or` and parentheses combine terms; an `identities/any` requires all its clauses on one identity.
4. `ne`, `gt`, `in`, `contains`, an unknown property, `jobTitle eq 'x'` and prototype names answer 400
   `Request_UnsupportedQuery`; `mail eq 'x` answers 400 `BadRequest`.
5. With `$top`, every page is filtered, the `nextLink` contains the filter, and the pages together cover each match
   once.
6. The compat `/v1.0/users` alias filters the same way.

## Tests

- Unit: `test/unit/graph-filter.test.ts` (property comparisons, `startswith`, `and`/`or`, `identities/any`,
  rejections).
- Integration: `test/integration/graph-filter.test.ts` (identity lookup, no match, property and extension filters,
  400 shapes, paging, compat alias).
