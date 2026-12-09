import { randomUUID } from 'node:crypto';
import { deterministicGuid } from '../config/directoryFile.js';
import { GUID_RE, type Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { AppRegistration } from '../store/types.js';
import type {
  CodeDeliveryRequest,
  CodeDeliveryResult,
  CodeSender,
  OtpRequestType,
} from './codeDelivery.js';
import {
  announceCallout,
  calloutClient,
  createCustomExtensionCaller,
  parseJsonAnswer,
  servicePrincipalRef,
  singleAction,
  type CalloutLog,
  type CalloutServices,
  type Failed,
  type ServicePrincipalRef,
} from './customExtension.js';

/**
 * The OnOtpSend custom authentication extension callout: a {@link CodeSender} that posts every
 * e-mail one-time code to a REST endpoint the way Entra External ID does, and reports a failed call
 * as an undelivered code (so no code is issued). See `docs/otp-send-callout.md`.
 *
 * The token, the `Authorization` header and the URL query are never logged. The generic caller
 * (token, POST, timeout, retries, error codes, logging) is `customExtension.ts`.
 */

export const OTP_SEND_EVENT_TYPE = 'microsoft.graph.authenticationEvent.emailOtpSend';
export const OTP_SEND_DATA_TYPE = 'microsoft.graph.onOtpSendCalloutData';
export const CONTINUE_ACTION = 'microsoft.graph.OtpSend.continueWithDefaultBehavior';

export interface OtpSendCalloutRequest {
  type: typeof OTP_SEND_EVENT_TYPE;
  source: string;
  data: {
    '@odata.type': typeof OTP_SEND_DATA_TYPE;
    otpContext: { identifier: string; onetimecode: string };
    tenantId: string;
    authenticationEventListenerId: string;
    customAuthenticationExtensionId: string;
    authenticationContext: {
      correlationId: string;
      client: { ip: string; locale: string; market: string };
      protocol: 'OAUTH2.0';
      requestType: OtpRequestType;
      clientServicePrincipal: ServicePrincipalRef;
      resourceServicePrincipal: ServicePrincipalRef;
    };
  };
}

export function buildOtpSendPayload(
  req: CodeDeliveryRequest,
  ctx: { tenantId: string; client?: AppRegistration | undefined },
): OtpSendCalloutRequest {
  const { tenantId } = ctx;
  const sp = servicePrincipalRef(tenantId, req.clientId, ctx.client?.displayName);
  return {
    type: OTP_SEND_EVENT_TYPE,
    source: `/tenants/${tenantId}/applications/${req.clientId}`,
    data: {
      '@odata.type': OTP_SEND_DATA_TYPE,
      otpContext: { identifier: req.to, onetimecode: req.code },
      tenantId,
      authenticationEventListenerId: deterministicGuid(`${tenantId}:onOtpSend:listener`),
      customAuthenticationExtensionId: deterministicGuid(`${tenantId}:onOtpSend:extension`),
      authenticationContext: {
        correlationId:
          req.correlationId !== undefined && GUID_RE.test(req.correlationId)
            ? req.correlationId
            : randomUUID(),
        client: calloutClient(req.clientIp, req.locale),
        protocol: 'OAUTH2.0',
        requestType: req.requestType,
        // No resource is known when a code is sent; the documented example repeats the app.
        clientServicePrincipal: sp,
        resourceServicePrincipal: { ...sp },
      },
    },
  };
}

/**
 * Judge the receiver's answer: success is exactly `200`, JSON, one `continueWithDefaultBehavior`
 * action. Retryable: 5xx only here (a 200 with a bad body would repeat the e-mail; 4xx is final).
 */
export function interpretOtpSendResponse(
  status: number,
  contentType: string | null,
  body: string,
): { ok: true } | Failed {
  const answer = parseJsonAnswer(status, contentType, body);
  if (!answer.ok) return answer;
  const action = singleAction(answer.json, CONTINUE_ACTION, body);
  return action.ok ? { ok: true } : action;
}

function noCodeSent(req: CodeDeliveryRequest): string {
  return `no ${req.requestType} code was sent to ${req.to} (client ${req.clientId})`;
}

function undelivered(f: Pick<Failed, 'name' | 'errorCode'>): CodeDeliveryResult {
  return { delivered: false, reason: f.name, errorCode: f.errorCode };
}

/** The one start-up line (and the warning for a resource that is not registered). */
export function announceOtpCallout(
  callout: NonNullable<Config['otpSendCallout']>,
  store: Store,
  log: CalloutLog,
): void {
  announceCallout('OTP send callout', callout, { store, log }, 'no code can be sent');
}

export interface OtpCalloutDeps extends CalloutServices {
  config: Config;
}

export function createOtpCalloutSender(deps: OtpCalloutDeps): CodeSender {
  const callout = deps.config.otpSendCallout;
  if (!callout) throw new Error('createOtpCalloutSender needs config.otpSendCallout');
  const caller = createCustomExtensionCaller({
    ...deps,
    endpoint: callout,
    label: 'OTP send callout',
  });

  return {
    async send(req) {
      const result = await caller.call({
        buildPayload: () =>
          buildOtpSendPayload(req, {
            tenantId: deps.config.tenantId,
            client: deps.store.apps.getByAppId(req.clientId),
          }),
        interpret: (status, contentType, body) => {
          const verdict = interpretOtpSendResponse(status, contentType, body);
          return verdict.ok ? { ok: true, value: undefined } : verdict;
        },
        describeSuccess: (ms) =>
          `OTP send callout accepted the ${req.requestType} code for ${req.to} (HTTP 200, ${ms} ms)`,
        describeOutcome: noCodeSent(req),
      });
      return result.ok ? { delivered: true } : undelivered(result);
    },
  };
}
