# Feature #40 — Simulated federation (social and custom OIDC providers)

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Simulated federation" in [roadmap](roadmap.md).
- **Dependencies:** [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (directory file, user flows, identities),
  [#6](2026-06-22_06-auth-code-pkce-signin.md) (sign-in and the signed authorize state),
  [native authentication](2026-12-05_40-external-id-native-auth.md) (native `redirect`), [#7](2026-06-22_07-refresh-token.md) (refresh rotation).
- **Status:** ✅ Implemented. Values marked **P** are provisional.

> External ID user flows can offer Google, Facebook, Apple and custom OpenID Connect providers next to the local
> account. The emulator simulates the provider **offline**: it is a page the emulator serves, no network call is made
> and no real account is involved. Inert unless the directory file declares `identityProviders` and a user flow lists
> them. User documentation: [`docs/federation.md`](../docs/federation.md).

---

## Scope

### In scope

- **Directory file.** `identityProviders[]` with `id`, `type` (`google`, `facebook`, `apple`, `oidc`), optional
  `displayName`, `issuer` (required for `oidc`, not allowed on the built-in types) and `profiles[]` (`sub`, `email`,
  optional `name`, `givenName`, `surname`); `userFlows[].identityProviders` lists provider ids. Unknown references,
  duplicate ids and an `oidc` provider without an issuer are load errors. The JSON Schema agrees.
- **`idp` value:** `google.com`, `facebook.com`, `appleid.apple.com` for the built-in types (**P**), the `issuer` for
  `oidc`.
- **Sign-in page.** For an app in a flow with providers, "Continue with <displayName>" buttons appear under the
  account picker or password form (under the e-mail page of an `emailOtp` flow). Apps in no flow, and runs without a
  directory file, see the page as before.
- **Simulated provider page** (`src/identity/federation/routes.ts`): `GET|POST /{tenant}/federation/{id}/simulate`,
  carrying the signed authorize state. Labelled "Simulated <Provider> - no network call"; offers the profiles and an
  e-mail / name form. A typed e-mail gets a stable synthetic subject (hash of the address).
- **Just-in-time users** (`src/identity/federation/jit.ts`): found by identity `{ signInType: federated, issuer: idp,
  issuerAssignedId: sub }`, else created from the profile (UPN and `mail` = the address, names from the profile, only
  the federated identity, no password). Repeat sign-ins keep the object id. When a local account owns the address the
  federated user is a separate account with UPN `sim-<hash>@<tenant domain>` (no automatic linking). A disabled user
  is refused ("This account is disabled.").
- **`domain_hint`** on `/authorize` equal to a provider's `idp` value or id (case-insensitive) skips the picker and
  redirects to the provider page; an unknown hint is ignored; `prompt=none` with an SSO session still returns a code.
- **`idp` claim** on ID and access token of a federated sign-in, stored on the authorization code and copied through
  every refresh rotation (migration 6: `authorization_codes.idp`, `refresh_tokens.idp`). A code issued from the SSO
  cookie alone has no `idp`; a local sign-in has none.
- **Native authentication:** an account whose only identities are federated gets `challenge_type: redirect` from
  `/initiate`, before the sign-in method is chosen.
- **Local flows ignore federated-only accounts:** hosted e-mail OTP sign-in and hosted password reset treat a
  federated-only account (and a federated twin of a disabled local user) as not found; a federated subject is not a
  sign-in name and does not match a `login_hint`.
- Graph and the directory file accept `federated` as an identity `signInType` (required `issuer` up to 512
  characters, `issuerAssignedId` up to 64 kept verbatim).

### Out of scope

- Real OIDC relying-party calls, real provider credentials, SAML and WS-Fed, claims from the provider other than the
  profile fields, collecting extra user-flow attributes for a federated user (**P**: no profile step), account
  linking, remembering the provider on the SSO session.

## Error cases

| Situation | Result |
|---|---|
| Tampered state, an app or redirect URI no longer registered, or a provider the app's flow does not offer | 400 "Invalid request" page |
| Unknown profile, or a typed e-mail that is not an address | provider page again with "That profile is not available." / "Enter an email address or pick a profile." |
| Disabled user | provider page again with "This account is disabled." |
| Native `/initiate` for a federated-only account | `challenge_type: redirect` |

## Acceptance criteria

1. The sign-in page of an app in a flow lists one button per provider; apps in no flow and runs without a directory
   see no button; an `emailOtp` flow shows them on the e-mail entry page.
2. The provider page is labelled as simulated and lists the profiles; a tampered state or an unlisted provider is
   rejected.
3. Picking a profile signs in: the code redeems for tokens with the right `idp` and a JIT user with a `federated`
   identity; a repeat sign-in keeps the `oid`; the `idp` survives a refresh; a local sign-in has no `idp`.
4. A typed e-mail gives a stable subject, and a custom OIDC provider's issuer is the `idp` value.
5. `domain_hint` equal to an `idp` value or id skips the picker; an unknown hint is ignored.
6. A local account that owns the address stays separate from the federated user (UPN `sim-…`), and the UPN is
   collision-free for subjects with unusual characters.
7. A federated-only account gets `redirect` natively and is not found by hosted e-mail OTP sign-in or password reset.
8. The directory loader rejects an `oidc` provider without issuer, an issuer on a built-in type, duplicate ids and
   unknown flow references.

## Tests

- Unit: `test/unit/federation.test.ts` (directory schema, `idp` values, domain-hint matching, JIT provisioning).
- Integration: `test/integration/federation.test.ts` (page, provider, sign-in, `domain_hint`, native),
  `test/integration/federated-local-auth.test.ts` (federated accounts in local flows).
