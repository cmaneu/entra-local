# Feature #40 — Multifactor authentication with an e-mail one-time passcode

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Multifactor authentication" in [roadmap](roadmap.md).
- **Dependencies:** [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (user flows),
  [native authentication](2026-12-05_40-external-id-native-auth.md) (native authentication), [#6](2026-06-22_06-auth-code-pkce-signin.md) (hosted
  sign-in), [#15](2026-06-24_15-device-code-flow.md) (device-code approval),
  [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) (code delivery seam),
  [sign-in parity](2026-12-08_40-external-id-signin-parity-email-otp.md) (SSO session).
- **Status:** ✅ Implemented (opt-in, default off). Items marked **P** are provisional.

> External ID can require a second factor (an e-mail one-time passcode or SMS) after the password, enforced per app
> through Conditional Access. The emulator has no policy objects, so MFA is a setting of a user flow and applies to the
> flow's apps. Only the e-mail passcode is emulated. User documentation: [`docs/mfa.md`](../docs/mfa.md).

---

## Scope

### In scope

- **Directory file:** `userFlows[].mfa { required, methods }`; `required` defaults to `true`, `methods` to `["email"]`
  (the only value; `sms`, an empty list and unknown keys are load errors). A flow without `mfa`, an app in no flow and
  `required: false` never challenge (`mfaPolicyFor`, `src/identity/mfa.ts`).
- **Strong method address:** `mail`, else an e-mail identity, else a UPN containing `@`. A user with none cannot
  complete MFA. Method ids are stable GUID-shaped values per user.
- **Hosted sign-in** (`src/identity/mfaHosted.ts`, `mfaPage.ts`): after the password (or the account choice when
  `REQUIRE_PASSWORD` is off) `/authorize` answers a "Verify your identity" page with the simulated e-mail panel; the
  6-digit code goes through the delivery seam (log, outbox `requestType: signIn`, OnOtpSend callout). A wrong code
  re-renders; an expired code (10 minutes) is replaced; "Resend code" sends another and invalidates the earlier one.
  State is a signed hidden field `__el_mfa` that lives 15 minutes from the first factor (a resend keeps the
  deadline); a verified code and state cannot be posted twice (an in-memory ledger). The SSO cookie is set only after
  the code is verified.
- **`amr` claim:** `["pwd","mfa"]` (`["mfa"]` without a password step) on the ID and access token of an MFA sign-in,
  persisted on the authorization code (migration 7, `authorization_codes.amr`); no `amr` for other sign-ins or for
  refresh-token redemptions (**P**: Entra does carry it).
- **SSO sessions** record the `amr` of their sign-in (migration 9, `sessions.amr`). An app that requires MFA accepts
  only a session whose `amr` has `mfa`: an interactive request runs the challenge for the session's user (the new
  session replaces the old one); `prompt=none` answers `interaction_required` with `AADSTS50076` (wording **P**); a
  session that passed MFA is reused silently and its code carries `amr` again.
- **Device-code approval** of an app that requires MFA asks for the e-mail code first unless the approval session
  already has `mfa`; the device-code tokens carry no `amr` (**P**).
- **Native authentication:** `initiate` accepts `capabilities` (`mfa_required`, `registration_required` ignored; an
  unknown value is `invalid_request` 90100). With `mfa_required` the `password` grant answers `invalid_grant`,
  `suberror: mfa_required`, `error_codes [50076]` and a `continuation_token`; `POST /oauth2/v2.0/introspect` lists
  the methods (`id`, `challenge_type: oob`, `challenge_channel: email`, masked `login_hint`); `challenge` with the token
  (and optionally the method `id`; an unknown id is `invalid_request`) sends an 8-digit code and answers
  `binding_method: prompt`; `grant_type=mfa_oob` with `oob` redeems it into tokens with `amr ["pwd","mfa"]`. A wrong
  code is `invalid_grant` / `invalid_oob_value` (50181); a resend invalidates the earlier code, and the code is single-use: replaying it
  is `invalid_oob_value` too (`test/integration/mfa-native.test.ts`).
- **Fail closed:** a client that did not send `mfa_required` gets `challenge_type: redirect` (reason "Client is missing
  mfa_required capability") from `initiate`, and a user with no address does too. If MFA applies at the `password`
  grant but the sign-in did not advertise the capability (or the user has no method) the grant answers `invalid_grant`
  50076 without `suberror` and issues no tokens (text **P**). Step tokens (`mfa`, `mfa_oob`) are refused at the
  password and oob grants, a first-factor token is refused by `mfa_oob`, and `/introspect` refuses a token that is not
  at the MFA step.

### Out of scope

- SMS, registering a strong method (`registration_required`, `/register/v1.0/*`), authentication-context-driven MFA,
  fraud protection, "remember this device", attempt caps.
- MFA at sign-up or password reset (the e-mail was just verified), at e-mail OTP sign-in
  (`signInMethod: emailOtp`: MFA does not apply in External ID, the flow's `mfa` is ignored, also for SSO) and at
  federated sign-in (a federated code has `idp` and no `amr`).
- `amr` on refreshed tokens and on device-code tokens.

## Error cases

| Situation | Result |
|---|---|
| Native password step, MFA applies, `mfa_required` advertised | 400 `invalid_grant`, `suberror: mfa_required`, 50076, `continuation_token` |
| Same, capability missing or no strong method | 400 `invalid_grant`, 50076, no `suberror` (**P**) |
| Wrong second-factor code (native) | 400 `invalid_grant`, `suberror: invalid_oob_value`, 50181 |
| Unknown `capabilities` value or method `id` | 400 `invalid_request`, 90100 (**P**) |
| `prompt=none`, MFA app, session without `mfa` | redirect `interaction_required`, `AADSTS50076` |
| Hosted: user without an address | error page |
| Hosted: expired flow state, replayed code or tampered `__el_mfa` | refused, no new code is sent |

## Acceptance criteria

1. With no `mfa` setting, with `required: false`, or for an app outside the flow, no challenge occurs.
2. Hosted: after a correct password the challenge page appears; the right code issues a code whose tokens carry
   `amr ["pwd","mfa"]`; a wrong password never reaches it; a wrong code re-renders and the right code still works; an
   expired code is replaced; resend delivers a second code and voids the first; a tampered state is rejected.
3. The account picker (`REQUIRE_PASSWORD` off) produces `amr ["mfa"]`.
4. An expired state is refused for verify and resend without sending a code; a resend keeps the flow lifetime; a
   verified state and code are accepted once.
5. A session from an app without MFA does not satisfy an MFA app (challenge, or `interaction_required` with
   `prompt=none`); a session that completed MFA is reused silently and its SSO code carries `amr`; completing the
   challenge from a `pwd` session upgrades the session.
6. An `emailOtp` flow with `mfa` issues no challenge.
7. Device-code approval of an MFA app requires the e-mail code, and is not asked again from a session that has `mfa`.
8. Native: the walk `password` -> `mfa_required` -> `introspect` -> `challenge` (with and without `id`) -> `mfa_oob`
   issues tokens with `amr ["pwd","mfa"]`; wrong code, unknown id, resend invalidation, wrong-step tokens and an
   unknown capability behave as in the error table.
9. Without `mfa_required`, `initiate` answers `redirect` with the reason, and the `password` grant fails closed
   (also when MFA is switched on after `initiate` advertised the capability: then `mfa_required` is answered).
10. An app without MFA signs in directly with or without the capability.
11. The directory loader accepts `mfa` (defaults resolved) and rejects `sms`, an empty `methods` and unknown keys.

## Tests

- Unit: `test/unit/mfa.test.ts` (directory schema, `mfaPolicyFor`, helpers).
- Integration: `test/integration/mfa-hosted.test.ts`, `test/integration/mfa-native.test.ts`,
  `test/integration/mfa-hardening.test.ts` (SSO sessions, state lifetime and one-time use, picker, `emailOtp`,
  device-code approval).
