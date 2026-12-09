# Feature #40 — Extension attributes as optional claims

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Extension attributes in tokens" in [roadmap](roadmap.md).
- **Dependencies:** token configuration (optional claims, [`docs/token-configuration.md`](../docs/token-configuration.md)),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md)
  (custom attributes in the directory file).
- **Status:** ✅ Implemented.

> In Entra External ID a custom user attribute reaches a token only when the app lists its
> `extension_<appIdWithoutDashes>_<Name>` claim in its optional claims. This feature emulates that opt-in so an app
> can read custom attributes from the ID or access token. User documentation:
> [`docs/token-configuration.md`](../docs/token-configuration.md#supported-optional-claims).

---

## Problem / scenario

A directory file declares `extensionAppId` and `customAttributes` (for example `Company`, `LoyaltyPoints`,
`AcceptedTerms`). The client app lists `extension_<id>_Company` under `optionalClaims.idToken`; the API app lists the
same under `optionalClaims.accessToken`. After sign-in the ID token carries the user's `Company`, and the access token
issued for the API carries it too.

## Scope

### In scope

- A claim name is **supported** when it resolves, through `parseExtensionWireName`
  (`src/config/customAttributes.ts`), against the directory's `extensionAppId` and a declared attribute. The match on
  the attribute name is case-insensitive; the claim is emitted under the declared spelling (`extensionWireName`).
- Resolution in `resolveOptionalClaims` / `resolveClaimValue` (`src/tokens/tokenConfig.ts`): the value is the user's
  `customAttributes[<name>]`, with its JSON type (string, boolean, integer), emitted only when the user has a value.
- Same configuration ownership as every optional claim: ID token from the **client** app's `optionalClaims.idToken`,
  access token from the **resource** app's `optionalClaims.accessToken`. Each app therefore has its own set of
  extension claims.
- `GET /admin/api/token-configuration/supported-claims` appends the declared wire names to both lists
  (`src/admin/routes.apps.ts`), so the portal does not flag them `unsupported`.
- The admin token preview and the issued token use the same resolver.

### Out of scope

- Emitting all custom attributes automatically (Entra requires the opt-in per app).
- Extension claims in SAML tokens, claims mapping policies, extension attributes of objects other than users.
- Claims returned by a callout (see [token issuance callout](2026-12-08_40-external-id-token-issuance-callout.md)).

## Behaviour

| Situation | Result |
|---|---|
| Declared attribute listed in the app's optional claims, user has a value | claim emitted with the value's JSON type |
| Declared attribute listed, user has no value | claim omitted |
| Name with another app id, or an attribute that is not declared | **unsupported**: preserved in the app configuration, never emitted; a warning is logged and the directory-file loader warns |
| No `extensionAppId` in the directory | every `extension_*` name is unsupported |
| Name spelt with a different case | emitted under the declared spelling |

## Acceptance criteria

1. With the declared attributes listed in the client's `idToken` and the API's `accessToken` collections, the ID
   token and the access token carry `Company` (string), `LoyaltyPoints` (integer) and `AcceptedTerms` (boolean) with
   their JSON types, under the declared spelling even when the configured name was lower-cased.
2. A user with no value for an attribute gets no claim (no `null`, no empty string).
3. An undeclared attribute and a name with a different extension app id are unsupported: not emitted, and the
   directory loader reports one warning each; a declared attribute produces no warning.
4. Without a directory (or without `extensionAppId`) no extension claim is supported.
5. `supported-claims` lists the declared wire names for both token kinds.
6. The access-token claim set comes from the resource app and the ID-token set from the client app; the other app's
   list is not consulted.

## Tests

- Unit: `test/unit/tokens-extension-claims.test.ts` (support check, wire names, typed values, unsupported names);
  `test/unit/tokens-token-config.test.ts`.
- Integration: `test/integration/ciam-directory.test.ts` (`extension attributes as optional claims`: typed values in
  both tokens, omitted when unset, warnings for foreign and undeclared names).
