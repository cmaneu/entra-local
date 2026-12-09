# Feature #40 — OnAttributeCollectionStart / OnAttributeCollectionSubmit callouts

- **Roadmap ref:** Iteration 5 — External ID parity & tooling, the row "Attribute collection callouts" in [roadmap](roadmap.md).
- **Dependencies:** [OnOtpSend callout](2026-12-06_40-external-id-otp-send-callout.md) (shared custom-extension caller),
  [hosted sign-up through user flows](2026-12-08_40-external-id-hosted-signup-user-flows.md),
  [native authentication](2026-12-05_40-external-id-native-auth.md) (native sign-up), [CIAM directory model](2026-12-05_40-external-id-ciam-directory.md) (attributes).
- **Status:** ✅ Implemented (opt-in, default off). Items marked **P** are provisional.

> In an External ID sign-up user flow two custom authentication extensions extend the attribute collection step:
> **OnAttributeCollectionStart** runs before the attribute page renders (prefill values, or block) and
> **OnAttributeCollectionSubmit** runs after the user submitted the attributes (overwrite values, show validation
> errors, or block). This feature emulates both for hosted and native sign-up. User documentation:
> [`docs/attribute-collection-callout.md`](../docs/attribute-collection-callout.md).

---

## Scope

### In scope

- Config `attributeCollectionCallout.{startUrl,submitUrl,resource,timeoutMs,maxRetries,appIds}` / env
  `ATTRIBUTE_COLLECTION_START_URL`, `ATTRIBUTE_COLLECTION_SUBMIT_URL`, `ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE`,
  `_TIMEOUT_MS`, `_MAX_RETRIES`, `_APP_IDS`. Each event is enabled by its own URL (absolute `http:`/`https:`); the
  resource (app id GUID or app id URI) is required with either URL and is shared; timeout 200-2000 ms (default 2000);
  retries 0-1 (default 1); `appIds` limits the callouts to listed client apps (empty: every app).
- Logic in `src/identity/attributeCollectionCallout.ts` on the shared caller `src/identity/customExtension.ts`
  (bearer token, POST, retries, 1003xxx errors, logging); one decoration, `app.attributeCollection`, serves the hosted
  step (`selfService.ts`) and native sign-up (`nativeAuth/signUp.ts`).
- **Where each event fires:**

  | Surface | Start | Submit |
  |---|---|---|
  | Hosted | after the e-mail code is verified, before the profile page renders | after local validation passes, before the user is created |
  | Native | when sign-up first answers `attributes_required` (not when all attributes came up front) | in the final step, when every attribute is present, before the user is created (**P**: Learn does not document the native mapping) |

- **Request:** `type` `microsoft.graph.authenticationEvent.attributeCollectionStart` / `...Submit`, `data.@odata.type`
  `microsoft.graph.onAttributeCollectionStartCalloutData` / `...SubmitCalloutData`, `authenticationContext` (client and
  resource service principals both the client app), `userSignUpInfo.attributes` (the flow's attributes by wire name
  with `stringDirectoryAttributeValue` / `int64DirectoryAttributeValue` / `booleanDirectoryAttributeValue`, `value`,
  `attributeType` `builtIn` or `directorySchemaExtension`) and `userSignUpInfo.identities`. Submit carries the entered
  values; the password is never sent. Unset values are `null` (`false` for booleans) (**P**).
- **Response:** HTTP 200, `application/json`, exactly one action (type compared case-insensitively):

  | Event | Action | Effect |
  |---|---|---|
  | Start | `continueWithDefaultBehavior` | render as usual |
  | Start | `setPrefillValues` (`inputs`) | hosted: form fields start with the values; native: ignored; keys the flow does not collect are ignored |
  | Start | `showBlockPage` (`title`, `message`) | hosted: block page, HTTP 403; native: `access_denied` with the message |
  | Submit | `continueWithDefaultBehavior` | create the user |
  | Submit | `modifyAttributeValues` (`attributes`) | the user is created from the returned values |
  | Submit | `showValidationError` (`message`, `attributeErrors`) | hosted: form again with the input, the message and each attribute error; native: 400 `invalid_grant`, `suberror` `attribute_validation_failed`, `invalid_attributes` `[{ "name" }]`, message and `<name>: <message>` in `error_description`, a `continuation_token` to resubmit |
  | Submit | `showBlockPage` | hosted: block page (403), no user; native: `access_denied`, no user |

  Values must match the attribute types (string; JSON integer or integer string; boolean or `"true"`/`"false"`),
  else the callout failed (1003003).
- Defaults when the action carries none: title `Sign-up blocked`, message `Please fix the below errors to proceed.`
  (**P**).

### Out of scope

- Other events, `behaviorOnError`, listener and application conditions, per-event resource, timeout or retries,
  https-only checks, collecting attributes for federated users.
- Callouts for sign-in, password reset or Graph user creation.

## Error cases

A timeout, connection error, non-200, wrong content type, malformed body, unknown action, or an unregistered resource
fails the step with the shared 1003xxx codes (see the OTP callout) and creates no user. Hosted: error page, HTTP 500,
naming the code. Native: `server_error`, `AADSTS1100001` with the inner code in the description. Both **P** (Learn
does not say what these surfaces show), mirroring the OTP callout. Escaped output: receiver messages are HTML-escaped
on hosted pages.

## Acceptance criteria

1. With both URLs unset no request is made and sign-up behaves as before; a start-only configuration never calls
   Submit; the `appIds` filter keeps other clients out.
2. Hosted: Start posts the documented payload and a `setPrefillValues` answer prefills the form; a block answer
   renders a 403 page with title and message and no form.
3. Hosted: Submit `modifyAttributeValues` is what the user is created from; `showValidationError` re-renders the form
   with the message and attribute errors; `showBlockPage` renders the block page and creates no user; receiver text is
   escaped; local validation failures do not reach Submit.
4. Native: Start fires when `attributes_required` is first answered and Submit when all attributes are present;
   `modifyAttributeValues` overwrites the submitted values; a validation error answers `attribute_validation_failed`
   with `{ name }` entries and a token that resubmits; a page-level message without attribute errors reaches
   `error_description`; a block at Start or Submit answers `access_denied` and creates no user.
5. A failing receiver fails the step (hosted 500 page with the code; native `server_error` 1100001 with the inner
   code); an unknown action is 1003012.
6. Configuration rules: resource required with either URL, timeout 200-2000, retries 0-1, independent events.

## Tests

- Unit: `test/unit/attribute-collection-callout.test.ts` (payload, Start and Submit interpretation, config).
- Integration: `test/integration/attribute-collection-callout.test.ts` (`native sign-up`, `hosted sign-up`).
