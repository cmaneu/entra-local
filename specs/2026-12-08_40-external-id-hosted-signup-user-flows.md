# Feature #40 — Hosted sign-up through user flows

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Hosted sign-up through user flows" in [roadmap](roadmap.md).
- **Dependencies:** [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md) (hosted self-service sign-up),
  [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (user flows, custom attributes, identities, `createUserFromFlow`),
  [native authentication](2026-12-05_40-external-id-native-auth.md) (native sign-up uses the same helpers).
- **Status:** ✅ Implemented (needs `SELF_SERVICE_SIGNUP=true`).

> Hosted sign-up (`prompt=create` or "Create one") used to collect a fixed profile and create a user with no sign-in
> identity, so it diverged from native sign-up. The profile step now renders the attributes of the app's user flow
> and creates the user with the same helper as native sign-up. User documentation:
> [`docs/self-service.md`](../docs/self-service.md#user-flows).

---

## Problem / scenario

A directory file assigns an app to a user flow with `attributes: ["givenName", "surname", "Company", "AcceptedTerms"]`.
A user who signs up on the hosted page sees those fields, and the account that results is the one native sign-up would
have created: lower-cased e-mail as UPN and `mail`, an `emailAddress` identity, the custom attributes stored.

## Scope

### In scope

- The app's flow is resolved with `flowForApp` (`src/identity/userFlows.ts`); the profile step in
  `src/identity/selfService.ts` renders one input per flow attribute:

  | Attribute | Input |
  |---|---|
  | `givenName`, `surname`, `displayName` | text |
  | custom `string` | text |
  | custom `boolean` | checkbox (a required consent must be checked) |
  | custom `int64` | number, `step="1"` |

  Every flow attribute is required and marked. Field names are `__el_given`, `__el_surname`, `__el_displayname`,
  `__el_attr_<Name>`.
- Validation with `validateAttributes`; a missing or invalid value shows the page again (HTTP 200, `role="alert"`)
  with the typed values.
- The user is created with `createUserFromFlow`: random object id, UPN and `mail` = lower-cased e-mail, an
  `emailAddress` identity with the tenant domain as issuer, custom attributes (`user.customAttributes`), display name
  "given surname" when the flow has no `displayName`.
- Duplicate check with `emailTaken`: UPN, `mail` **and** sign-in identities, case-insensitive; at the e-mail step and
  again right before the user is created.
- An app in no flow keeps the plain form (given name and surname required, display name optional) through
  `DEFAULT_USER_FLOW`; it now also gets the `emailAddress` identity.
- Hosted sign-up keeps its loose address rule at the e-mail step (`allowDotlessEmail`): `dev@contoso` is accepted.
  Native sign-up and Graph keep the dotted-domain rule.

### Out of scope

- Attribute pages configured per flow beyond the list of attributes (ordering, labels, optionality), social providers
  on the sign-up page (see [federation](2026-12-08_40-external-id-federation.md)), callouts around the profile step
  (see [attribute collection callouts](2026-12-08_40-external-id-attribute-collection-callouts.md)).

## Error cases

| Situation | Result |
|---|---|
| Address already used by a UPN, `mail` or identity | e-mail step page "An account with this email address already exists." with **Sign in instead** |
| Address claimed by another account between the e-mail step and the final step | the profile step fails and no user is created |
| Missing or invalid attribute (empty text, unchecked required boolean, non-integer number) | profile page again, with an error naming the attribute |
| Callout failure for the e-mail code | unchanged 400 page "We could not send the verification code. Please try again." |

## Acceptance criteria

1. For an app in a flow the profile page has inputs of the right type per attribute, a `req` marker, no display-name
   input when the flow lacks `displayName`.
2. A missing required attribute or a non-integer number re-renders the page with the typed values and creates no user.
3. A successful sign-up redirects to the app's redirect URI and the user has the typed names, display name "given
   surname", `customAttributes` with their JSON types, and exactly one identity
   `{ emailAddress, <tenant domain>, <lower-cased e-mail> }`.
4. An address that only an identity holds is refused at the e-mail step; one claimed meanwhile is refused at the final
   step.
5. `dev@contoso` signs up through a flow.
6. An app in no flow gets the given-name / surname / display-name form, requires given name and surname, keeps an
   explicit display name, defaults it to "given surname", and gets the `emailAddress` identity.
7. With `SELF_SERVICE_SIGNUP` off nothing changes (see [self-service sign-up](2026-12-05_40-external-id-self-service-signup.md)).

## Tests

- Integration: `test/integration/self-service-signup-flow.test.ts` (`app in a user flow`, `dotless e-mail addresses`,
  `app in no flow`); `test/integration/self-service-signup.test.ts`.
- Unit: `test/unit/self-service.test.ts`, `test/unit/directory-ciam.test.ts` (flow and attribute validation).
- E2E: `test/e2e/self-service-signup.e2e.ts` (real `msal-browser` hosted sign-up).
