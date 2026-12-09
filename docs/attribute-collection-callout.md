# OnAttributeCollectionStart and OnAttributeCollectionSubmit callouts

In an Entra External ID (customer) sign-up user flow, two custom authentication extensions extend the attribute
collection step: **OnAttributeCollectionStart** runs before the attribute page renders (prefill values, or block
the sign-up) and **OnAttributeCollectionSubmit** runs after the user submitted the attributes (overwrite values,
show validation errors, or block). Entra Local emulates both: set the URL of an event and the sign-up calls your
REST API the way the real service does.

With both URLs unset nothing changes: no call is made and sign-up behaves as before.

> **Development only.** The token the emulator sends is signed with the emulator's own key, and the callout is a
> plain HTTP request to whatever URL you configure.

Contracts (Microsoft Learn):

- [Create a custom authentication extension for OnAttributeCollectionStart and OnAttributeCollectionSubmit](https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-attribute-collection)
- [OnAttributeCollectionStart event reference](https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-onattributecollectionstart-retrieve-return-data)
- [OnAttributeCollectionSubmit event reference](https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-onattributecollectionsubmit-retrieve-return-data)

The caller (bearer token, timeout, retries, error codes 1003xxx, logging) is shared with the
[OTP send callout](otp-send-callout.md) and the [token issuance callout](token-issuance-callout.md); what those
pages say about the token, validating it, timeouts, retries and logging applies here too.

## Configuration

| Env var                                   | Config file key                        | Default            | Rule                                                                                                                                                                                  |
| ----------------------------------------- | -------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ATTRIBUTE_COLLECTION_START_URL`          | `attributeCollectionCallout.startUrl`  | unset (off)        | Absolute `http:` or `https:` URL of the Start receiver. Empty counts as unset.                                                                                                        |
| `ATTRIBUTE_COLLECTION_SUBMIT_URL`         | `attributeCollectionCallout.submitUrl` | unset (off)        | Same, for the Submit receiver. Each event is independent.                                                                                                                             |
| `ATTRIBUTE_COLLECTION_CALLOUT_RESOURCE`   | `attributeCollectionCallout.resource`  | unset              | **Required with either URL.** App id (GUID) or app id URI of the receiver's app registration; the bearer token's `aud`. Shared by both events.                                       |
| `ATTRIBUTE_COLLECTION_CALLOUT_TIMEOUT_MS` | `attributeCollectionCallout.timeoutMs` | `2000`             | 200-2000, per attempt, both events.                                                                                                                                                   |
| `ATTRIBUTE_COLLECTION_CALLOUT_MAX_RETRIES`| `attributeCollectionCallout.maxRetries`| `1`                | 0-1; retried on timeout, connection error and 5xx only.                                                                                                                               |
| `ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS`    | `attributeCollectionCallout.appIds`    | empty (every app)  | Comma-separated client app ids the callouts apply to.                                                                                                                                 |

## Where each event fires

| Surface                                   | Start                                                                                              | Submit                                                                                                                                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted pages (`/authorize`, sign-up)      | After the e-mail code is verified, before the profile (attribute) page renders                     | After the form passes local validation (required values, types, password policy), before the user is created                                                                                           |
| Native authentication (`/signup/v1.0`)    | When the sign-up first answers `attributes_required` (not when all attributes were sent up front) | In the final step, when every attribute is present, before the user is created (covers attributes sent at `/start`, `/continue` with `grant_type=attributes`, and the oob/password grants that finish) |

## Request

`POST` with `Authorization: Bearer <token>` and a JSON body. For Start:

```json
{
  "type": "microsoft.graph.authenticationEvent.attributeCollectionStart",
  "source": "/tenants/<tenantId>/applications/<clientAppId>",
  "data": {
    "@odata.type": "microsoft.graph.onAttributeCollectionStartCalloutData",
    "tenantId": "...",
    "authenticationEventListenerId": "...",
    "customAuthenticationExtensionId": "...",
    "authenticationContext": {
      "correlationId": "...",
      "client": { "ip": "...", "locale": "en-us", "market": "en-us" },
      "protocol": "OAUTH2.0",
      "clientServicePrincipal": {},
      "resourceServicePrincipal": {}
    },
    "userSignUpInfo": {
      "attributes": {
        "givenName": {
          "@odata.type": "microsoft.graph.stringDirectoryAttributeValue",
          "value": null,
          "attributeType": "builtIn"
        },
        "extension_<appIdNoDashes>_Points": {
          "@odata.type": "microsoft.graph.int64DirectoryAttributeValue",
          "value": null,
          "attributeType": "directorySchemaExtension"
        }
      },
      "identities": [
        { "signInType": "email", "issuer": "<tenant domain>", "issuerAssignedId": "user@example.dev" }
      ]
    }
  }
}
```

Submit uses `attributeCollectionSubmit` / `onAttributeCollectionSubmitCalloutData` and carries the values the user
entered. `attributes` holds the attributes of the user flow (without a flow, the hosted page collects `givenName`,
`surname`, `displayName`; native authentication `givenName`, `surname`). Custom attributes use the
`extension_<extensionAppId without dashes>_<Name>` wire name, with `int64DirectoryAttributeValue` for integers and
`booleanDirectoryAttributeValue` for booleans. The password is never sent. The service principals repeat the client
app (the documented example does); no separate resource is known during sign-up.

## Response

`200`, `Content-Type: application/json`, exactly one action. Matching of the action `@odata.type` ignores case.

| Event  | Action (`@odata.type`)                                                  | Effect                                                                                                                                                                                                                                                   |
| ------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start  | `microsoft.graph.attributeCollectionStart.continueWithDefaultBehavior`  | Render the page as usual.                                                                                                                                                                                                                                |
| Start  | `...setPrefillValues` with `inputs`                                     | Hosted: the form fields start with those values. Native: **ignored** (the app renders its own form). Keys the flow does not collect are ignored.                                                                                                        |
| Start  | `...showBlockPage` with `title`, `message`                              | Hosted: a block page (HTTP 403). Native: error `access_denied` with the message as `error_description`.                                                                                                                                                 |
| Submit | `microsoft.graph.attributeCollectionSubmit.continueWithDefaultBehavior` | Create the user.                                                                                                                                                                                                                                         |
| Submit | `...modifyAttributeValues` with `attributes`                            | The user is created from the returned values (the rest of what the user entered is kept). Keys the flow does not collect are ignored.                                                                                                                    |
| Submit | `...showValidationError` with `message`, `attributeErrors`              | Hosted: the form is shown again with the user's input, the page-level message and each attribute's error under its field. Native: `invalid_grant` / `attribute_validation_failed` with `invalid_attributes` (`{ "name" }` per attribute, by wire name), the page-level `message` and each `<name>: <message>` appended to `error_description`, and a `continuation_token` to resubmit the attributes with. |
| Submit | `...showBlockPage` with `title`, `message`                              | Hosted: block page (HTTP 403), no user. Native: error `access_denied`, no user.                                                                                                                                                                          |

Value types must match the request: a string for string attributes, a JSON integer (or integer string) for
`int64`, a boolean (or `"true"`/`"false"`) for booleans. Anything else is a failed callout (`1003003`).

## When the callout fails

A timeout, connection error, non-200 status, wrong content type, malformed body, unknown action or a resource that
is not a registered application fails the step with the 1003xxx code of the
[troubleshooting guide](https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-troubleshoot);
no user is created. Hosted: an error page (HTTP 500) naming the code. Native: `server_error`, `AADSTS1100001`
with the inner code in the description. **Provisional**: Learn does not say what the sign-up page or the native
API show when an attribute collection callout fails, so these mirror the OTP send callout.

## Provisional behaviour

Marked in the code, to be replaced from golden fixtures captured against a real tenant:

- Values of attributes in the request that are not set yet: `null` (`false` for booleans).
- The default block title (`Sign-up blocked`) and default validation message when the action carries none.
- The HTTP status and look of the hosted block page and of a failed callout page.
- Native: the `access_denied` error for a block, the texts in `error_description` (Learn documents only `{ name }` entries in `invalid_attributes`), the
  `continuation_token` on a validation error.
- Native Submit fires in the final step rather than when attributes arrive; with attributes sent up front the
  callout therefore runs after the code (and password) are verified.
