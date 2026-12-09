# Federation (simulated social and custom OIDC providers)

External ID lets a user flow offer social providers (Google, Facebook, Apple) and custom OpenID Connect
providers next to the local account. Entra Local simulates this **offline**: the provider is a page served by
the emulator, so no network call is ever made and no real account is involved. It is off unless the directory
file declares `identityProviders` and a user flow lists them.

## Configuration

In the [directory file](directory-file.md):

```json
{
  "identityProviders": [
    {
      "id": "google",
      "type": "google",
      "profiles": [{ "sub": "g-1", "email": "ada@gmail.test", "givenName": "Ada", "surname": "Lovelace" }]
    },
    { "id": "contoso", "type": "oidc", "displayName": "Contoso SSO", "issuer": "https://idp.contoso.test" }
  ],
  "userFlows": [
    { "id": "signup-signin", "displayName": "Sign up and sign in", "applications": ["<app id>"],
      "attributes": ["givenName", "surname"], "identityProviders": ["google", "contoso"] }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Referenced by `userFlows[].identityProviders`; used in the URL. |
| `type` | `google`, `facebook`, `apple` or `oidc`. |
| `displayName` | Button label. Defaults to Google, Facebook, Apple or Custom OIDC. |
| `issuer` | `oidc` only: the `idp` claim value. |
| `profiles[]` | Fake people the provider page offers: `sub`, `email`, optional `name`, `givenName`, `surname`. |

The `idp` claim value is `google.com`, `facebook.com` or `appleid.apple.com` for the built-in types and the
`issuer` for `oidc`. Microsoft Learn documents the `idp` claim but not these exact values for External ID
social providers, so they are **provisional**.

## Flow

1. `/authorize` for an app whose flow lists providers shows "Continue with <displayName>" under the account
   picker or password form (the local account stays). Apps in no flow, and runs without a directory file, see
   the same page as before. In a flow with `signInMethod: emailOtp` the buttons appear under the email entry
   page (not on its later steps or error re-renders).
2. A button goes to `GET /{tenant}/federation/{id}/simulate?state=<signed authorize state>`: a page labelled
   "Simulated <Provider> - no network call" with the seeded profiles and an email/name form.
3. `POST` on the same path provisions the user just in time and finishes sign-in as the local sign-in does
   (SSO session cookie, authorization code, redirect).
4. `domain_hint` on `/authorize` equal to a provider's `idp` value or id (case-insensitive) skips the picker
   and redirects straight to step 2. An unknown hint is ignored. `prompt=none` with an SSO session still
   returns a code without going through the provider.

A typed email gets a stable synthetic subject (a hash of the address), so signing in again with it returns the
same user.

## Just-in-time users

The user is found by identity `{ signInType: "federated", issuer: <idp value>, issuerAssignedId: <sub> }`. When
there is none, one is created from the profile: UPN and `mail` are the email address, display name, given name
and surname come from the profile, and the only identity is the federated one (no password, no local sign-in
identity). A repeat sign-in keeps the object id. If a local account already owns the address the federated user
is a separate account (no automatic linking) with a UPN `sim-<12 hex>@<tenant domain>`, a hash of the
provider issuer and subject. A disabled user is refused.

Provisional: attributes a user flow requires beyond the built-in profile fields (custom attributes, a boolean
consent) are **not** collected for a federated user; there is no profile step after the provider page.

## Tokens

ID and access tokens carry `idp` for a federated sign-in and not otherwise. The value is stored on the
authorization code and copied through every refresh-token rotation (migration 6 adds an `idp` column to
`authorization_codes` and `refresh_tokens`), so refreshed tokens keep the claim. An SSO session does not
remember the provider: a code issued from the session cookie alone (for example `prompt=none`) has no `idp`.

## Native authentication

An account whose only identities are `federated` gets `{"challenge_type":"redirect"}` from
`/oauth2/v2.0/initiate`, as in External ID where a social account cannot use native authentication. This check runs before the
`emailOtp` method choice.

## Graph

`federated` is an accepted `signInType` for `identities` in Graph user writes and in the directory file.
Graph user writes store it as `federated`, with a required `issuer` (up to 512 characters) and an
`issuerAssignedId` (up to 64 characters) that is kept verbatim, so a subject such as `auth0|abc` is
accepted; the `userName` character rules do not apply to it.
