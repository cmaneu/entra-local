import type { FastifyReply } from 'fastify';
import { sendOAuthError, type OAuthErrorOptions } from '../oauthErrors.js';
import type { PasswordPolicyReason } from '../passwordPolicy.js';

/**
 * The only place for native-authentication error codes and texts. Every error is HTTP 400 with the
 * canonical AADSTS-style body (`oauthErrors.ts`); `correlation_id` echoes `client-request-id`, and the
 * description carries the `Trace ID` / `Correlation ID` / `Timestamp` suffix the builder appends.
 * Values marked provisional are guesses at Entra External ID's wire contract, to be replaced from
 * golden fixtures captured against a real tenant.
 */

export type NativeErrorPreset = Omit<OAuthErrorOptions, 'correlationId' | 'status'>;

/** Send a native-auth error (always HTTP 400). */
export function sendNativeError(
  reply: FastifyReply,
  options: NativeErrorPreset,
  correlationId: string,
): FastifyReply {
  return sendOAuthError(reply, { ...options, status: 400, correlationId });
}

export function missingParam(name: string): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [900144],
    description: `AADSTS900144: The request body must contain the following parameter: '${name}'.`,
  };
}

/** The `challenge_type` list must contain `redirect` (R1: the client has to support the fallback). */
export function missingRedirect(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [901007],
    description:
      "AADSTS901007: The challenge_type list parameter does not include the 'redirect' type.",
  };
}

// provisional: replace from golden fixtures (error code and text)
export function unsupportedChallengeType(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description:
      'AADSTS90100: The challenge_type list parameter contains an unsupported challenge type.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function invalidClientId(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'AADSTS90100: The client_id parameter is empty or not valid.',
  };
}

export function unknownClient(clientId: string, tenantId: string): NativeErrorPreset {
  return {
    error: 'unauthorized_client',
    errorCodes: [700016],
    description: `AADSTS700016: Application with identifier '${clientId}' was not found in the directory '${tenantId}'.`,
  };
}

// provisional: replace from golden fixtures (error code and text; the suberror is from R1)
export function confidentialClient(): NativeErrorPreset {
  return {
    error: 'invalid_client',
    errorCodes: [700016],
    suberror: 'nativeauthapi_disabled',
    description: 'AADSTS700016: Native authentication is only available to public clients.',
  };
}

export function userNotFound(): NativeErrorPreset {
  return {
    error: 'user_not_found',
    errorCodes: [50034],
    description: 'AADSTS50034: The user account does not exist in this directory.',
  };
}

/**
 * An unreadable, tampered or other-client continuation token. Entra answers `invalid_grant` at
 * sign-in and `invalid_request` at sign-up `/continue` and every reset endpoint (R1).
 */
export function invalidContinuation(error: 'invalid_grant' | 'invalid_request'): NativeErrorPreset {
  return {
    error,
    errorCodes: [55200],
    description: 'AADSTS55200: The continuation_token is invalid.',
  };
}

export function expiredContinuation(): NativeErrorPreset {
  return {
    error: 'expired_token',
    errorCodes: [552003],
    description: 'AADSTS552003: The continuation_token is expired.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function wrongStep(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'AADSTS90100: The continuation_token provided is not valid for this endpoint.',
  };
}

export function wrongPassword(): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50126],
    description: 'AADSTS50126: Error validating credentials due to invalid username or password.',
  };
}

export function userDisabled(): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50057],
    description: 'AADSTS50057: The user account is disabled.',
  };
}

export function userGone(): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50034],
    description: 'AADSTS50034: The user account does not exist in this directory.',
  };
}

export function invalidOob(): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50181],
    suberror: 'invalid_oob_value',
    // provisional: replace from golden fixtures
    description: 'AADSTS50181: The one-time code is incorrect.',
  };
}

export function invalidScope(): NativeErrorPreset {
  return {
    error: 'invalid_scope',
    errorCodes: [70011],
    description: "AADSTS70011: The provided value for the input parameter 'scope' is not valid.",
  };
}

/**
 * The code could not be sent. Entra answered `server_error` / AADSTS1100001 with the inner
 * custom-extension code when the OnOtpSend receiver failed (seen from a real tenant's receiver
 * failure); `extensionErrorCode` is that inner code (1003xxx) when known.
 */
// provisional: replace from golden fixtures (HTTP status and text)
export function codeSendFailed(extensionErrorCode?: number): NativeErrorPreset {
  return {
    error: 'server_error',
    errorCodes: [1100001],
    description:
      'AADSTS1100001: Non-retryable error has occurred.' +
      (extensionErrorCode !== undefined ? ` Custom extension error ${extensionErrorCode}.` : ''),
  };
}

// provisional: replace from golden fixtures (error code and text)
export function invalidUsername(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'AADSTS90100: The username parameter is empty or not valid.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function userAlreadyExists(): NativeErrorPreset {
  return {
    error: 'user_already_exists',
    errorCodes: [1003037],
    description:
      'AADSTS1003037: It looks like you may already have an account. Please sign in instead.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function credentialRequired(continuationToken: string): NativeErrorPreset {
  return {
    error: 'credential_required',
    errorCodes: [55103],
    description: 'AADSTS55103: Credential required.',
    extra: { continuation_token: continuationToken },
  };
}

/** One attribute a sign-up still needs, as the `required_attributes` entry describes it. */
export interface RequiredAttributeBody {
  name: string;
  type: string;
  required: true;
}

// provisional: replace from golden fixtures (error code, text and entry shape)
export function attributesRequired(
  continuationToken: string,
  requiredAttributes: readonly RequiredAttributeBody[],
): NativeErrorPreset {
  return {
    error: 'attributes_required',
    errorCodes: [55106],
    description: 'User attributes required',
    extra: { continuation_token: continuationToken, required_attributes: requiredAttributes },
  };
}

// provisional: replace from golden fixtures (error code, text and the shape of invalid_attributes)
export function attributeValidationFailed(
  names: readonly string[],
  continuationToken?: string,
  /** Per-attribute texts (OnAttributeCollectionSubmit `attributeErrors`), by name. */
  messages: Readonly<Record<string, string>> = {},
  /** The receiver's page-level message. */
  pageMessage?: string,
): NativeErrorPreset {
  // `invalid_attributes` entries are `{ name }`; the receiver's texts travel in the description.
  const texts = [
    ...(pageMessage ? [pageMessage] : []),
    ...Object.entries(messages)
      .filter(([, message]) => message !== '')
      .map(([name, message]) => `${name}: ${message}`),
  ];
  return {
    error: 'invalid_grant',
    errorCodes: [55107],
    suberror: 'attribute_validation_failed',
    description: ['AADSTS55107: User attribute validation failed.', ...texts].join(' '),
    extra: {
      ...(continuationToken !== undefined ? { continuation_token: continuationToken } : {}),
      invalid_attributes: names.map((name) => ({ name })),
    },
  };
}

// provisional: replace from golden fixtures (error, code and text of a sign-up blocked by a
// showBlockPage action of an attribute collection callout; native authentication has no page)
export function signUpBlocked(message: string): NativeErrorPreset {
  return { error: 'access_denied', description: message };
}

// provisional: replace from golden fixtures (error code and text)
export function malformedAttributes(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [900144],
    description: "AADSTS900144: The 'attributes' parameter must be a JSON object.",
  };
}

const PASSWORD_ERRORS: Record<PasswordPolicyReason, { suberror: string; description: string }> = {
  too_short: {
    suberror: 'password_too_short',
    description: 'AADSTS399246: The password is too short.',
  },
  too_long: {
    suberror: 'password_too_long',
    description: 'AADSTS399246: The password is too long.',
  },
  too_weak: {
    suberror: 'password_too_weak',
    description: 'AADSTS399246: The password does not meet the complexity requirements.',
  },
};

// provisional: replace from golden fixtures (placeholder error code and texts)
export function passwordPolicyError(reason: PasswordPolicyReason): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [399246],
    ...PASSWORD_ERRORS[reason],
  };
}

// provisional: replace from golden fixtures (error code and text)
export function userHasNoPassword(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [500222],
    description: 'AADSTS500222: The user does not have a password.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function passwordResetDisabled(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'Self-service password reset is not enabled for this tenant.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function unsupportedGrant(grantType: string): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [70003],
    description: `The grant_type '${grantType}' is not supported.`,
  };
}

/**
 * MFA is required after the password: `invalid_grant` with `suberror: mfa_required` and a
 * continuation token for `/introspect` and `/challenge`.
 */
// provisional: replace from golden fixtures (error code and text)
export function mfaRequired(continuationToken: string): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50076],
    suberror: 'mfa_required',
    description:
      'AADSTS50076: Due to a configuration change made by your administrator, you must use multifactor authentication to access this resource.',
    extra: { continuation_token: continuationToken },
  };
}

/**
 * MFA applies but the client cannot complete it inline (no `mfa_required` capability, or no strong
 * method): the `/token` counterpart of the `redirect` challenge type, so the client falls back to
 * the browser.
 */
// provisional: replace from golden fixtures (error code and text)
export function mfaWebFallback(reason: string): NativeErrorPreset {
  return {
    error: 'invalid_grant',
    errorCodes: [50076],
    description: `AADSTS50076: Multifactor authentication is required and cannot be completed in the app (${reason}). Use the web sign-in.`,
  };
}

// provisional: replace from golden fixtures (error code and text)
export function unsupportedCapability(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'AADSTS90100: The capabilities parameter contains an unsupported capability.',
  };
}

// provisional: replace from golden fixtures (error code and text)
export function unknownMfaMethod(): NativeErrorPreset {
  return {
    error: 'invalid_request',
    errorCodes: [90100],
    description: 'AADSTS90100: The id parameter does not match a registered authentication method.',
  };
}
