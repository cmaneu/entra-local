import type { CalloutEndpoint } from '../config/schema.js';
import type { Store } from '../store/store.js';
import { servicePrincipalObjectId } from '../tokens/claims.js';

/**
 * The generic part of an Entra custom authentication extension callout: the bearer token for the
 * extension's resource, one POST per attempt with a timeout, the retries, the mapping of failures to
 * Entra's custom-extension error codes (troubleshooting guide, 1003xxx) and the logging. The event
 * specifics (payload, what a good answer looks like) belong to the caller: `otpCallout.ts` for
 * OnOtpSend, `tokenIssuanceCallout.ts` for OnTokenIssuanceStart.
 *
 * Source of the codes: https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-troubleshoot
 *
 * The token, the `Authorization` header and the URL query are never logged.
 */

/** How much of a failing answer's body is logged. */
const BODY_EXCERPT_LENGTH = 200;
/** Query parameter values shorter than this are not scrubbed individually (they would mangle the log). */
const MIN_SECRET_LENGTH = 4;

/** Entra's custom-extension error code (troubleshooting guide) plus a stable name for the logs. */
export interface CalloutFailure {
  errorCode: number;
  name: string;
  retryable: boolean;
  detail: string;
  /** The receiver's body for status and body problems, uncut: scrubbed before it is cut for a log. */
  body?: string;
}

export type Failed = { ok: false } & CalloutFailure;

export const FAILURES = {
  unexpected: { errorCode: 1003001, name: 'CustomExtensionUnexpectedError' },
  invalidStatus: { errorCode: 1003002, name: 'CustomExtensionInvalidHTTPStatus' },
  invalidBody: { errorCode: 1003003, name: 'CustomExtensionInvalidResponseBody' },
  timedOut: { errorCode: 1003005, name: 'CustomExtensionTimedOut' },
  invalidContentType: { errorCode: 1003006, name: 'CustomExtensionInvalidResponseContentType' },
  nullClaims: { errorCode: 1003007, name: 'CustomExtensionNullClaimsResponse' },
  emptyResponse: { errorCode: 1003009, name: 'CustomExtensionEmptyResponse' },
  invalidActionCount: { errorCode: 1003010, name: 'CustomExtensionInvalidNumberOfActions' },
  invalidActionType: { errorCode: 1003012, name: 'CustomExtensionInvalidActionType' },
  resourceNotFound: {
    errorCode: 1003016,
    name: 'CustomExtensionResourceServicePrincipalNotFound',
  },
  claimsSizeExceeded: { errorCode: 1003025, name: 'CustomExtensionResponseClaimsSizeExceeded' },
  emptyClaimKey: { errorCode: 1003026, name: 'CustomExtensionNullOrEmptyClaimKeyNotSupported' },
  connection: { errorCode: 1003027, name: 'CustomExtensionConnectionError' },
} as const;

export function failure(
  kind: keyof typeof FAILURES,
  retryable: boolean,
  detail = '',
  body?: string,
): Failed {
  return {
    ok: false,
    ...FAILURES[kind],
    retryable,
    detail,
    ...(body ? { body } : {}),
  };
}

function normalizeActionType(value: unknown): string {
  return typeof value === 'string' ? value.replace(/^#/, '').toLowerCase() : '';
}

/**
 * The checks every custom extension answer must pass: HTTP `200`, `application/json`, a body that
 * parses. Retryable: 5xx only (a 200 with a bad body would repeat the call's side effect; 4xx is
 * final). Returns the parsed JSON.
 */
export function parseJsonAnswer(
  status: number,
  contentType: string | null,
  body: string,
): { ok: true; json: unknown } | Failed {
  if (status !== 200) {
    return failure('invalidStatus', status >= 500, `HTTP ${status}`, body);
  }
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return failure('invalidContentType', false, `Content-Type ${contentType ?? '(none)'}`);
  }
  if (body.trim() === '') return failure('emptyResponse', false);
  try {
    return { ok: true, json: JSON.parse(body) as unknown };
  } catch {
    return failure('invalidBody', false, '', body);
  }
}

/**
 * The answer's only action, which must be of `actionType` (`@odata.type`, a leading `#` and the case
 * ignored). `body` is the raw answer, kept for the failure's log line.
 */
export function singleAction(
  json: unknown,
  actionType: string,
  body: string,
): { ok: true; action: Record<string, unknown> } | Failed {
  const actions = (json as { data?: { actions?: unknown } } | null)?.data?.actions;
  if (!Array.isArray(actions) || actions.length !== 1) {
    return failure('invalidActionCount', false, '', body);
  }
  const action = actions[0] as Record<string, unknown> | null;
  if (action === null || normalizeActionType(action['@odata.type']) !== actionType.toLowerCase()) {
    return failure('invalidActionType', false, '', body);
  }
  return { ok: true, action };
}

/** Default `client.locale`/`client.market` when the request has no `Accept-Language`. */
const DEFAULT_LOCALE = 'en-us';
const DEFAULT_CLIENT_IP = '127.0.0.1';

/** A service principal as the callout payloads describe it. */
export interface ServicePrincipalRef {
  id: string;
  appId: string;
  appDisplayName: string;
  displayName: string;
}

/** The service principal of `appId`; its names are `displayName`, else the app id. */
export function servicePrincipalRef(
  tenantId: string,
  appId: string,
  displayName: string = appId,
): ServicePrincipalRef {
  return {
    id: servicePrincipalObjectId(tenantId, appId),
    appId,
    appDisplayName: displayName,
    displayName,
  };
}

/** The payload's `authenticationContext.client`, with the defaults for an unknown IP or locale. */
export function calloutClient(
  ip: string | undefined,
  locale: string | undefined,
): { ip: string; locale: string; market: string } {
  const lower = locale?.toLowerCase() ?? DEFAULT_LOCALE;
  return { ip: ip ?? DEFAULT_CLIENT_IP, locale: lower, market: lower };
}

/** The receiver app's id (GUID) for `resource` (app id or app id URI), if it is registered. */
export function resolveCalloutAudience(store: Store, resource: string): string | undefined {
  const exact = store.apps.getByAppIdUri(resource) ?? store.apps.getByAppId(resource);
  if (exact) return exact.appId;
  // Case-insensitive for this lookup only (an upper-case GUID or app id URI in the setting).
  const wanted = resource.toLowerCase();
  const found =
    store.apps.getByAppId(wanted) ??
    store.apps
      .list({ top: 1000 })
      .find((a) => a.appId.toLowerCase() === wanted || a.appIdUri?.toLowerCase() === wanted);
  return found?.appId;
}

/** `origin + path` of the callout URL: what is safe to log (never the query). */
export function describeCalloutTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '(invalid URL)';
  }
}

/** Query string forms and each parameter value (raw, decoded, encoded) that must not be logged. */
function collectQuerySecrets(url: string): string[] {
  let query: string;
  try {
    query = new URL(url).search;
  } catch {
    return []; // validated at load time
  }
  if (query.length <= 1) return [];
  const secrets = [query, query.slice(1)];
  for (const value of new URLSearchParams(query).values()) {
    if (value.length < MIN_SECRET_LENGTH) continue;
    secrets.push(value, encodeURIComponent(value));
    try {
      secrets.push(decodeURIComponent(value));
    } catch {
      // not percent-encoded
    }
  }
  return secrets;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A failed fetch's system error code (`ECONNREFUSED`, ...) when it has one, else its message. */
function connectionErrorDetail(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : errorMessage(err);
}

export interface CalloutLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** What every callout needs besides its endpoint (the event modules' deps extend this). */
export interface CalloutServices {
  store: Store;
  mintToken: (audience: string) => Promise<string>;
  log: CalloutLog;
  /** Tests. */
  fetch?: typeof fetch;
  /** Milliseconds; durations in the logs. */
  now?: () => number;
}

export interface CustomExtensionCallerDeps extends CalloutServices {
  endpoint: CalloutEndpoint;
  /** Prefix of every log line, for example `OTP send callout`. */
  label: string;
}

/**
 * The one start-up line of a callout and, when its resource is not registered, a warning that
 * `blocked` (for example `no code can be sent`) until it is. `settings` extends the line's list.
 */
export function announceCallout(
  label: string,
  endpoint: CalloutEndpoint,
  services: Pick<CalloutServices, 'store' | 'log'>,
  blocked: string,
  settings: readonly string[] = [],
): void {
  const listed = [
    `resource ${endpoint.resource}`,
    `timeout ${endpoint.timeoutMs} ms`,
    `retries ${endpoint.maxRetries}`,
    ...settings,
  ];
  services.log.info(
    `${label} enabled: ${describeCalloutTarget(endpoint.url)} (${listed.join(', ')})`,
  );
  if (resolveCalloutAudience(services.store, endpoint.resource) === undefined) {
    services.log.warn(
      `${label} resource '${endpoint.resource}' matches no registered application: ` +
        `${blocked} until an app with that id or app id URI exists`,
    );
  }
}

export interface CustomExtensionCall<T> {
  /** The request body, built and serialized once and shared by the retries. */
  buildPayload: () => unknown;
  /** Judge one answer; a failure with `retryable` set is repeated while attempts remain. */
  interpret: (
    status: number,
    contentType: string | null,
    body: string,
  ) => { ok: true; value: T } | Failed;
  /** The log line for an accepted answer. */
  describeSuccess: (ms: number) => string;
  /** What did not happen, for the failure lines (for example `no signUp code was sent to ...`). */
  describeOutcome: string;
}

export type CustomExtensionResult<T> = { ok: true; value: T; ms: number } | Failed;

export interface CustomExtensionCaller {
  call<T>(call: CustomExtensionCall<T>): Promise<CustomExtensionResult<T>>;
}

type Attempt<T> = { ok: true; value: T; ms: number } | (Failed & { ms: number });

export function createCustomExtensionCaller(
  deps: CustomExtensionCallerDeps,
): CustomExtensionCaller {
  const { url, resource, timeoutMs, maxRetries } = deps.endpoint;
  const { label } = deps;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? ((): number => Date.now());
  const target = describeCalloutTarget(url);
  const querySecrets = collectQuerySecrets(url);
  const maxAttempts = 1 + maxRetries;

  /** Free text that may reach the log: no URL query (whole or by value), no token. */
  const scrub = (text: string, token?: string): string => {
    let out = text.split(url).join(target);
    const secrets = [...querySecrets, ...(token ? [token] : [])].sort(
      (a, b) => b.length - a.length,
    );
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  };

  /** A failure's log text: the whole body is scrubbed first, then cut. */
  const describeFailure = (f: Failed, token: string): string => {
    const body = f.body ? `: ${scrub(f.body, token).slice(0, BODY_EXCERPT_LENGTH)}` : '';
    return `${scrub(f.detail, token)}${body}`;
  };

  async function attempt<T>(
    token: string,
    payload: string,
    interpret: CustomExtensionCall<T>['interpret'],
  ): Promise<Attempt<T>> {
    const started = now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: payload,
        redirect: 'manual',
        signal: controller.signal,
      });
      const body = await res.text();
      const verdict = interpret(res.status, res.headers.get('content-type'), body);
      return { ...verdict, ms: now() - started };
    } catch (err) {
      const ms = now() - started;
      if (timedOut) return { ...failure('timedOut', true), ms };
      return { ...failure('connection', true, scrub(connectionErrorDetail(err), token)), ms };
    } finally {
      clearTimeout(timer);
    }
  }

  async function run<T>(call: CustomExtensionCall<T>): Promise<CustomExtensionResult<T>> {
    const audience = resolveCalloutAudience(deps.store, resource);
    if (audience === undefined) {
      const f = failure('resourceNotFound', false);
      deps.log.error(
        `${label} failed: ${call.describeOutcome}. ${f.name} (${f.errorCode}): ` +
          `resource '${resource}' matches no registered application`,
      );
      return f;
    }
    const token = await deps.mintToken(audience);
    const payload = JSON.stringify(call.buildPayload());

    let made = 0;
    let last: (Failed & { ms: number }) | undefined;
    while (made < maxAttempts) {
      made++;
      const result = await attempt(token, payload, call.interpret);
      if (result.ok) {
        deps.log.info(call.describeSuccess(result.ms));
        return result;
      }
      last = result;
      const reason = describeFailure(result, token);
      deps.log.warn(
        `${label} attempt ${made}/${maxAttempts} to ${target} failed: ${result.name} ` +
          `(${result.errorCode}) after ${result.ms} ms` +
          (reason ? ` - ${reason}` : ''),
      );
      if (!result.retryable) break;
    }
    const f = last ?? { ...failure('unexpected', false), ms: 0 };
    const reason = describeFailure(f, token);
    deps.log.error(
      `${label} failed after ${made} attempt(s): ${call.describeOutcome}. ` +
        `Last error: ${f.name} (${f.errorCode})` +
        (reason ? ` ${reason}` : ''),
    );
    return f;
  }

  return {
    async call(call) {
      try {
        return await run(call);
      } catch (err) {
        const f = failure('unexpected', false);
        deps.log.error(
          `${label} failed: ${call.describeOutcome}. ${f.name} (${f.errorCode}) ` +
            scrub(errorMessage(err)),
        );
        return f;
      }
    },
  };
}

/** The `AADSTS` text of a failed callout in an OAuth error (shared by the callouts' native presets). */
export function customExtensionErrorDescription(extensionErrorCode: number | undefined): string {
  return (
    'AADSTS1100001: Non-retryable error has occurred.' +
    (extensionErrorCode !== undefined ? ` Custom extension error ${extensionErrorCode}.` : '')
  );
}
