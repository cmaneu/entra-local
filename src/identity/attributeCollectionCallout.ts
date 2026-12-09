import { randomUUID } from 'node:crypto';
import { BUILT_IN_ATTRIBUTES, type CustomAttributeDataType } from '../config/customAttributes.js';
import { deterministicGuid, resolveTenantDomain } from '../config/directoryFile.js';
import type { ResolvedFlowAttribute } from '../config/directoryFile.js';
import { GUID_RE, type Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { AppRegistration, CustomAttributeValue } from '../store/types.js';
import {
  announceCallout,
  calloutClient,
  createCustomExtensionCaller,
  failure,
  parseJsonAnswer,
  servicePrincipalRef,
  type CalloutLog,
  type CalloutServices,
  type CustomExtensionCaller,
  type Failed,
  type ServicePrincipalRef,
} from './customExtension.js';
import { attributeWireName, parseExtensionName } from './userFlows.js';

/**
 * The OnAttributeCollectionStart and OnAttributeCollectionSubmit custom authentication extension
 * callouts of the External ID sign-up. Start fires before the attribute collection page renders
 * (the receiver can prefill values or block the sign-up); Submit fires after the user submitted
 * the attributes (the receiver can overwrite values, return validation errors or block). The
 * hosted pages (`selfService.ts`) and native authentication (`nativeAuth/signUp.ts`) call it. See
 * `docs/attribute-collection-callout.md`.
 *
 * Contract:
 * https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-attribute-collection
 * https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-onattributecollectionstart-retrieve-return-data
 * https://learn.microsoft.com/en-us/entra/identity-platform/custom-extension-onattributecollectionsubmit-retrieve-return-data
 * The generic caller (token, POST, timeout, retries, error codes, logging) is `customExtension.ts`.
 */

export const START_EVENT_TYPE = 'microsoft.graph.authenticationEvent.attributeCollectionStart';
export const START_DATA_TYPE = 'microsoft.graph.onAttributeCollectionStartCalloutData';
export const SUBMIT_EVENT_TYPE = 'microsoft.graph.authenticationEvent.attributeCollectionSubmit';
export const SUBMIT_DATA_TYPE = 'microsoft.graph.onAttributeCollectionSubmitCalloutData';

export const START_ACTIONS = {
  continue: 'microsoft.graph.attributeCollectionStart.continueWithDefaultBehavior',
  prefill: 'microsoft.graph.attributeCollectionStart.setPrefillValues',
  block: 'microsoft.graph.attributeCollectionStart.showBlockPage',
} as const;
export const SUBMIT_ACTIONS = {
  continue: 'microsoft.graph.attributeCollectionSubmit.continueWithDefaultBehavior',
  modify: 'microsoft.graph.attributeCollectionSubmit.modifyAttributeValues',
  validationError: 'microsoft.graph.attributeCollectionSubmit.showValidationError',
  block: 'microsoft.graph.attributeCollectionSubmit.showBlockPage',
} as const;

/** Directory attribute value types of the request (`userSignUpInfo.attributes`). */
const VALUE_TYPES: Record<CustomAttributeDataType, string> = {
  string: 'microsoft.graph.stringDirectoryAttributeValue',
  boolean: 'microsoft.graph.booleanDirectoryAttributeValue',
  int64: 'microsoft.graph.int64DirectoryAttributeValue',
};

/** Title of a block page whose action carries none. */
// provisional: Learn shows `title` in its sample but does not say what a missing one renders
export const DEFAULT_BLOCK_TITLE = 'Sign-up blocked';
/** Page-level message of a validation error whose action carries none. */
// provisional
export const DEFAULT_VALIDATION_MESSAGE = 'Please fix the below errors to proceed.';

/** The values of the attributes being collected, by attribute short name (`givenName`, `loyalty`). */
export type AttributeValues = Record<string, CustomAttributeValue | ''>;

export interface AttributeCollectionContext {
  tenantId: string;
  /** For the wire names of custom attributes and the identity issuer. */
  config: Pick<Config, 'directory'>;
  /** The client application (the `client_id`). */
  client: AppRegistration;
  /** The verified sign-up e-mail address. */
  email: string;
  /** The attributes the flow collects. */
  attributes: readonly ResolvedFlowAttribute[];
  /** What the user typed so far (Submit) or the defaults (Start: empty). */
  values: AttributeValues;
  clientIp?: string | undefined;
  locale?: string | undefined;
  correlationId?: string | undefined;
}

export interface AttributeCollectionRequest {
  type: string;
  source: string;
  data: {
    '@odata.type': string;
    tenantId: string;
    authenticationEventListenerId: string;
    customAuthenticationExtensionId: string;
    authenticationContext: {
      correlationId: string;
      client: { ip: string; locale: string; market: string };
      protocol: 'OAUTH2.0';
      clientServicePrincipal: ServicePrincipalRef;
      resourceServicePrincipal: ServicePrincipalRef;
    };
    userSignUpInfo: {
      attributes: Record<
        string,
        {
          '@odata.type': string;
          value: CustomAttributeValue | null;
          attributeType: 'builtIn' | 'directorySchemaExtension';
        }
      >;
      identities: { signInType: 'email'; issuer: string; issuerAssignedId: string }[];
    };
  };
}

/** The wire value of an attribute: its typed value, `false` for an unset boolean, else `null`. */
function wireValue(
  dataType: CustomAttributeDataType,
  value: CustomAttributeValue | '' | undefined,
): CustomAttributeValue | null {
  if (value === undefined || value === '') return dataType === 'boolean' ? false : null;
  return value;
}

export function buildAttributeCollectionPayload(
  event: 'start' | 'submit',
  ctx: AttributeCollectionContext,
): AttributeCollectionRequest {
  const { tenantId } = ctx;
  const sp = servicePrincipalRef(tenantId, ctx.client.appId, ctx.client.displayName);
  const attributes: AttributeCollectionRequest['data']['userSignUpInfo']['attributes'] = {};
  for (const attr of ctx.attributes) {
    attributes[attributeWireName(ctx.config, attr)] = {
      '@odata.type': VALUE_TYPES[attr.dataType],
      value: wireValue(attr.dataType, ctx.values[attr.name]),
      attributeType: attr.custom ? 'directorySchemaExtension' : 'builtIn',
    };
  }
  const name = event === 'start' ? 'onAttributeCollectionStart' : 'onAttributeCollectionSubmit';
  return {
    type: event === 'start' ? START_EVENT_TYPE : SUBMIT_EVENT_TYPE,
    source: `/tenants/${tenantId}/applications/${ctx.client.appId}`,
    data: {
      '@odata.type': event === 'start' ? START_DATA_TYPE : SUBMIT_DATA_TYPE,
      tenantId,
      authenticationEventListenerId: deterministicGuid(`${tenantId}:${name}:listener`),
      customAuthenticationExtensionId: deterministicGuid(`${tenantId}:${name}:extension`),
      authenticationContext: {
        correlationId:
          ctx.correlationId !== undefined && GUID_RE.test(ctx.correlationId)
            ? ctx.correlationId
            : randomUUID(),
        client: calloutClient(ctx.clientIp, ctx.locale),
        protocol: 'OAUTH2.0',
        // No separate resource is known during sign-up; the documented example repeats the app.
        clientServicePrincipal: sp,
        resourceServicePrincipal: { ...sp },
      },
      userSignUpInfo: {
        attributes,
        identities: [
          {
            signInType: 'email',
            issuer: resolveTenantDomain(ctx.config.directory, tenantId),
            issuerAssignedId: ctx.email,
          },
        ],
      },
    },
  };
}

/** What the Start callout decided. */
export type StartOutcome =
  | { kind: 'continue' }
  /** Default values for the form, by attribute short name. */
  | { kind: 'prefill'; values: Record<string, CustomAttributeValue> }
  | { kind: 'block'; title: string; message: string }
  | { kind: 'failed'; errorCode: number; name: string };

/** What the Submit callout decided. */
export type SubmitOutcome =
  | { kind: 'continue' }
  /** Values that replace what the user typed, by attribute short name. */
  | { kind: 'modify'; values: Record<string, CustomAttributeValue> }
  | { kind: 'validationError'; message: string; attributeErrors: Record<string, string> }
  | { kind: 'block'; title: string; message: string }
  | { kind: 'failed'; errorCode: number; name: string };

type ActionVerdict = { ok: true; action: Record<string, unknown>; type: string } | Failed;

/** The answer's only action, whose `@odata.type` (a leading `#` and the case ignored) is one of `allowed`. */
function oneOfActions(json: unknown, allowed: readonly string[], body: string): ActionVerdict {
  const actions = (json as { data?: { actions?: unknown } } | null)?.data?.actions;
  if (!Array.isArray(actions) || actions.length !== 1) {
    return failure('invalidActionCount', false, '', body);
  }
  const action = actions[0] as Record<string, unknown> | null;
  const raw = action?.['@odata.type'];
  const type = typeof raw === 'string' ? raw.replace(/^#/, '').toLowerCase() : '';
  const match = allowed.find((a) => a.toLowerCase() === type);
  if (action === null || typeof action !== 'object' || match === undefined) {
    return failure('invalidActionType', false, '', body);
  }
  return { ok: true, action, type: match };
}

/** Coerce a response value to the attribute's type; `undefined` when it does not fit. */
function coerceValue(
  dataType: CustomAttributeDataType,
  value: unknown,
): CustomAttributeValue | undefined {
  switch (dataType) {
    case 'string':
      return typeof value === 'string' ? value : undefined;
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      return undefined;
    case 'int64': {
      if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
      if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return undefined;
      const n = Number(value);
      return Number.isSafeInteger(n) ? n : undefined;
    }
  }
}

/** The attribute a response key names (wire name; built-ins case-insensitive), if the flow collects it. */
function attributeOfKey(
  config: Pick<Config, 'directory'>,
  attributes: readonly ResolvedFlowAttribute[],
  key: string,
): ResolvedFlowAttribute | undefined {
  const builtIn = BUILT_IN_ATTRIBUTES.find((b) => b.toLowerCase() === key.toLowerCase());
  const name = builtIn ?? parseExtensionName(config, key);
  return name === undefined ? undefined : attributes.find((a) => a.name === name);
}

/**
 * The `inputs` / `attributes` object of an action as typed values. Keys the flow does not collect are
 * ignored (Learn: "extra attributes ... are ignored"); a value of the wrong type is an invalid body.
 */
function readValues(
  object: unknown,
  ctx: Pick<AttributeCollectionContext, 'config' | 'attributes'>,
  body: string,
): { ok: true; values: Record<string, CustomAttributeValue> } | Failed {
  if (object === undefined || object === null) return { ok: true, values: {} };
  if (typeof object !== 'object' || Array.isArray(object)) {
    return failure('invalidBody', false, 'attribute values are not an object', body);
  }
  const values: Record<string, CustomAttributeValue> = {};
  for (const [key, raw] of Object.entries(object)) {
    const attr = attributeOfKey(ctx.config, ctx.attributes, key);
    if (!attr) continue;
    const value = coerceValue(attr.dataType, raw);
    if (value === undefined) {
      return failure(
        'invalidBody',
        false,
        `attribute '${key}' is not of type ${attr.dataType}`,
        body,
      );
    }
    values[attr.name] = value;
  }
  return { ok: true, values };
}

function readBlock(
  action: Record<string, unknown>,
  body: string,
): { ok: true; title: string; message: string } | Failed {
  const { title, message } = action;
  if (typeof message !== 'string' || message === '') {
    return failure('invalidBody', false, 'showBlockPage has no message', body);
  }
  if (title !== undefined && typeof title !== 'string') {
    return failure('invalidBody', false, 'showBlockPage title is not a string', body);
  }
  return {
    ok: true,
    title: title === undefined || title === '' ? DEFAULT_BLOCK_TITLE : title,
    message,
  };
}

/** Judge a Start answer: `200`, JSON, exactly one of the three documented actions. Retryable: 5xx only. */
export function interpretStartResponse(
  status: number,
  contentType: string | null,
  body: string,
  ctx: Pick<AttributeCollectionContext, 'config' | 'attributes'>,
): { ok: true; outcome: StartOutcome } | Failed {
  const answer = parseJsonAnswer(status, contentType, body);
  if (!answer.ok) return answer;
  const verdict = oneOfActions(answer.json, Object.values(START_ACTIONS), body);
  if (!verdict.ok) return verdict;
  switch (verdict.type) {
    case START_ACTIONS.prefill: {
      const read = readValues(verdict.action.inputs, ctx, body);
      return read.ok ? { ok: true, outcome: { kind: 'prefill', values: read.values } } : read;
    }
    case START_ACTIONS.block: {
      const block = readBlock(verdict.action, body);
      return block.ok
        ? { ok: true, outcome: { kind: 'block', title: block.title, message: block.message } }
        : block;
    }
    default:
      return { ok: true, outcome: { kind: 'continue' } };
  }
}

/** Judge a Submit answer: `200`, JSON, exactly one of the four documented actions. Retryable: 5xx only. */
export function interpretSubmitResponse(
  status: number,
  contentType: string | null,
  body: string,
  ctx: Pick<AttributeCollectionContext, 'config' | 'attributes'>,
): { ok: true; outcome: SubmitOutcome } | Failed {
  const answer = parseJsonAnswer(status, contentType, body);
  if (!answer.ok) return answer;
  const verdict = oneOfActions(answer.json, Object.values(SUBMIT_ACTIONS), body);
  if (!verdict.ok) return verdict;
  switch (verdict.type) {
    case SUBMIT_ACTIONS.modify: {
      const read = readValues(verdict.action.attributes, ctx, body);
      return read.ok ? { ok: true, outcome: { kind: 'modify', values: read.values } } : read;
    }
    case SUBMIT_ACTIONS.block: {
      const block = readBlock(verdict.action, body);
      return block.ok
        ? { ok: true, outcome: { kind: 'block', title: block.title, message: block.message } }
        : block;
    }
    case SUBMIT_ACTIONS.validationError: {
      const { message, attributeErrors } = verdict.action;
      if (message !== undefined && typeof message !== 'string') {
        return failure('invalidBody', false, 'message is not a string', body);
      }
      if (
        attributeErrors !== undefined &&
        (typeof attributeErrors !== 'object' ||
          attributeErrors === null ||
          Array.isArray(attributeErrors))
      ) {
        return failure('invalidBody', false, 'attributeErrors is not an object', body);
      }
      const errors: Record<string, string> = {};
      for (const [key, text] of Object.entries(attributeErrors ?? {})) {
        if (typeof text !== 'string') {
          return failure('invalidBody', false, `attributeErrors['${key}'] is not a string`, body);
        }
        const attr = attributeOfKey(ctx.config, ctx.attributes, key);
        if (attr) errors[attr.name] = text;
      }
      return {
        ok: true,
        outcome: {
          kind: 'validationError',
          message: message === undefined || message === '' ? DEFAULT_VALIDATION_MESSAGE : message,
          attributeErrors: errors,
        },
      };
    }
    default:
      return { ok: true, outcome: { kind: 'continue' } };
  }
}

export interface AttributeCollectionCallout {
  /** Whether the Start callout is configured. */
  readonly hasStart: boolean;
  /** Whether the Submit callout is configured. */
  readonly hasSubmit: boolean;
  /** Whether the callouts apply to this client app (the `ATTRIBUTE_COLLECTION_CALLOUT_APP_IDS` filter). */
  appliesTo(clientAppId: string): boolean;
  start(ctx: AttributeCollectionContext): Promise<StartOutcome>;
  submit(ctx: AttributeCollectionContext): Promise<SubmitOutcome>;
}

/** The start-up lines (and the warning for a resource that is not registered). */
export function announceAttributeCollectionCallout(
  callout: NonNullable<Config['attributeCollectionCallout']>,
  store: Store,
  log: CalloutLog,
): void {
  const apps = callout.appIds.length > 0 ? callout.appIds.join(',') : 'all';
  if (callout.start) {
    announceCallout(
      'Attribute collection start callout',
      callout.start,
      { store, log },
      'no sign-up can reach the attribute collection page',
      [`apps ${apps}`],
    );
  }
  if (callout.submit) {
    announceCallout(
      'Attribute collection submit callout',
      callout.submit,
      { store, log },
      'no sign-up can be completed',
      [`apps ${apps}`],
    );
  }
}

export interface AttributeCollectionDeps extends CalloutServices {
  config: Config;
}

export function createAttributeCollectionCallout(
  deps: AttributeCollectionDeps,
): AttributeCollectionCallout {
  const callout = deps.config.attributeCollectionCallout;
  if (!callout) {
    throw new Error('createAttributeCollectionCallout needs config.attributeCollectionCallout');
  }
  const apps = new Set(callout.appIds.map((id) => id.toLowerCase()));
  const callerFor = (
    endpoint: NonNullable<typeof callout.start>,
    label: string,
  ): CustomExtensionCaller => createCustomExtensionCaller({ ...deps, endpoint, label });
  const startCaller = callout.start
    ? callerFor(callout.start, 'Attribute collection start callout')
    : undefined;
  const submitCaller = callout.submit
    ? callerFor(callout.submit, 'Attribute collection submit callout')
    : undefined;

  return {
    hasStart: startCaller !== undefined,
    hasSubmit: submitCaller !== undefined,
    appliesTo: (clientAppId) => apps.size === 0 || apps.has(clientAppId.toLowerCase()),

    async start(ctx) {
      if (!startCaller) return { kind: 'continue' };
      const result = await startCaller.call({
        buildPayload: () => buildAttributeCollectionPayload('start', ctx),
        interpret: (status, contentType, body) => {
          const verdict = interpretStartResponse(status, contentType, body, ctx);
          return verdict.ok ? { ok: true, value: verdict.outcome } : verdict;
        },
        describeSuccess: (ms) =>
          `Attribute collection start callout accepted the request for ${ctx.email} ` +
          `(client ${ctx.client.appId}, HTTP 200, ${ms} ms)`,
        describeOutcome: `the attribute collection of ${ctx.email} did not start (client ${ctx.client.appId})`,
      });
      return result.ok
        ? result.value
        : { kind: 'failed', errorCode: result.errorCode, name: result.name };
    },

    async submit(ctx) {
      if (!submitCaller) return { kind: 'continue' };
      const result = await submitCaller.call({
        buildPayload: () => buildAttributeCollectionPayload('submit', ctx),
        interpret: (status, contentType, body) => {
          const verdict = interpretSubmitResponse(status, contentType, body, ctx);
          return verdict.ok ? { ok: true, value: verdict.outcome } : verdict;
        },
        describeSuccess: (ms) =>
          `Attribute collection submit callout accepted the request for ${ctx.email} ` +
          `(client ${ctx.client.appId}, HTTP 200, ${ms} ms)`,
        describeOutcome: `no account was created for ${ctx.email} (client ${ctx.client.appId})`,
      });
      return result.ok
        ? result.value
        : { kind: 'failed', errorCode: result.errorCode, name: result.name };
    },
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    /** The attribute collection callouts of the sign-up; `undefined` unless configured. */
    attributeCollection: AttributeCollectionCallout | undefined;
  }
}
