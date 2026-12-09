import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  BUILT_IN_ATTRIBUTES,
  type CustomAttributeDataType,
} from '../../config/customAttributes.js';
import type { ResolvedUserFlow } from '../../config/directoryFile.js';
import type { Config } from '../../config/schema.js';
import { hashPassword } from '../../store/hashing.js';
import type { CustomAttributeValue } from '../../store/types.js';
import {
  type AttributeCollectionContext,
  type StartOutcome,
  type SubmitOutcome,
} from '../attributeCollectionCallout.js';
import { field } from '../clientAuth.js';
import { primaryLanguageTag } from '../codeDelivery.js';
import { checkPasswordPolicy } from '../passwordPolicy.js';
import { normalizeEmail } from '../selfService.js';
import { correlationId } from '../token.js';
import {
  UserAlreadyExistsError,
  UserFlowAttributesError,
  InvalidEmailError,
  attributeWireName,
  createUserFromFlow,
  emailTaken,
  isValidEmail,
  parseExtensionName,
  signUpCollectsPassword,
  signUpFlowFor,
  usesEmailOtp,
  validateAttributes,
} from '../userFlows.js';
import {
  bodyOf,
  codeIsCurrent,
  fail,
  newFlowId,
  oobChallengeBody,
  openToken,
  readOfferedChallengeTypes,
  sendJson,
  sendOobCode,
  sendRedirect,
} from './common.js';
import { resolveNativeClient, type NativeAuthContext } from './context.js';
import { hashNativeCode, inSteps, type SignUpState, type SignUpStep } from './continuationToken.js';
import {
  attributeValidationFailed,
  attributesRequired,
  codeSendFailed,
  credentialRequired,
  invalidOob,
  invalidUsername,
  malformedAttributes,
  missingParam,
  passwordPolicyError,
  signUpBlocked,
  unsupportedGrant,
  userAlreadyExists,
  wrongStep,
  type NativeErrorPreset,
  type RequiredAttributeBody,
} from './errors.js';

/**
 * Native-authentication sign-up: `/signup/v1.0/start` (validate the address, early password and
 * attributes), `/challenge` (send the code, or open the password step) and `/continue` (the `oob`,
 * `password` and `attributes` grants). Each `continue` either advances the sign-up or answers with
 * the next thing it needs as an error carrying a fresh continuation token. The account is created
 * once the code is verified, a password is held (when `REQUIRE_PASSWORD`) and every attribute the
 * user flow collects is present; the result is a `completed` token for the `continuation_token`
 * grant. The password is only ever kept in the token as its scrypt hash.
 */

// provisional: replace from golden fixtures
export const ATTRIBUTE_WIRE_TYPES: Readonly<Record<CustomAttributeDataType, string>> = {
  string: 'string',
  boolean: 'boolean',
  int64: 'int',
};

/** The `required_attributes` entries for the flow attributes named in `missing` (flow order, wire names). */
export function requiredAttributes(
  config: Pick<Config, 'directory'>,
  flow: ResolvedUserFlow,
  missing: readonly string[],
): RequiredAttributeBody[] {
  return flow.attributes
    .filter((a) => missing.includes(a.name))
    .map((a) => ({
      name: attributeWireName(config, a),
      type: ATTRIBUTE_WIRE_TYPES[a.dataType],
      required: true,
    }));
}

export type ParsedAttributes =
  | { ok: true; values: Record<string, CustomAttributeValue | ''> }
  | { ok: false; reason: 'malformed' }
  | { ok: false; reason: 'invalid'; invalid: string[] };

/** Coerce a wire value to the declared type; `undefined` when it does not fit. */
function coerce(
  dataType: CustomAttributeDataType,
  value: unknown,
): CustomAttributeValue | undefined {
  switch (dataType) {
    case 'string':
      return typeof value === 'string' ? value : undefined;
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const text = typeof value === 'string' ? value.toLowerCase() : '';
      if (text === 'true') return true;
      if (text === 'false') return false;
      return undefined;
    }
    case 'int64': {
      // Only safe integers (all within int64), so a stored value is exactly what was sent (no
      // silent rounding). A string must be canonical: no `+`, no leading zeros, no `-0`.
      if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
      if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return undefined;
      const n = Number(value);
      return Number.isSafeInteger(n) && String(n) === value ? n : undefined;
    }
  }
}

/**
 * Parse the `attributes` request field: a JSON object whose keys are built-in names or custom
 * attribute wire names (`extension_<appId>_<Name>`) and whose values are strings (or JSON
 * booleans / integers). Values are coerced to the declared type (a boolean may be `"true"`, an
 * int64 `"42"`). A key that is unknown or that the flow does not collect is ignored (as Entra
 * does); a value of the wrong type for a collected attribute is `invalid` (reported by wire name).
 * An empty string is kept for every type: it counts as missing.
 */
export function parseAttributesField(
  config: Pick<Config, 'directory'>,
  flow: ResolvedUserFlow,
  raw: string,
): ParsedAttributes {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'malformed' };
  }

  const values: Record<string, CustomAttributeValue | ''> = {};
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    const builtIn = BUILT_IN_ATTRIBUTES.find((b) => b.toLowerCase() === key.toLowerCase());
    const name = builtIn ?? parseExtensionName(config, key);
    const attr = name === undefined ? undefined : flow.attributes.find((a) => a.name === name);
    if (!attr) continue;
    if (value === '') {
      values[attr.name] = '';
      continue;
    }
    const coerced = coerce(attr.dataType, value);
    if (coerced === undefined) invalid.push(attributeWireName(config, attr));
    else values[attr.name] = coerced;
  }
  return invalid.length > 0 ? { ok: false, reason: 'invalid', invalid } : { ok: true, values };
}

/** A token for `state` after `patch`: version and expiry are re-issued, a stale code hash is dropped. */
function reissue(
  ctx: NativeAuthContext,
  state: SignUpState,
  patch: { step?: SignUpStep; codeHash?: string; passwordHash?: string } = {},
): string {
  const { v: _v, exp: _exp, codeHash: _codeHash, ...rest } = state;
  return ctx.tokens.issue({ ...rest, ...patch });
}

export async function handleSignUpStart(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const offered = readOfferedChallengeTypes(request, reply, body);
  if (!offered) return;

  const username = field(body, 'username');
  if (!username) return fail(request, reply, missingParam('username'));

  // Sign-up is a code-verified flow; with `REQUIRE_PASSWORD` the client must also be able to take a
  // password, unless the app's flow signs in by e-mail one-time passcode (no password is collected).
  if (
    !ctx.config.selfServiceSignUp ||
    !offered.has('oob') ||
    (signUpCollectsPassword(ctx.config, client.app.appId) && !offered.has('password'))
  ) {
    return sendRedirect(reply);
  }

  const email = normalizeEmail(username);
  if (!isValidEmail(email)) return fail(request, reply, invalidUsername());
  if (emailTaken(ctx.store, email)) return fail(request, reply, userAlreadyExists());

  const clientId = client.app.appId;
  const flow = signUpFlowFor(ctx.config, clientId);

  let attributes: Record<string, CustomAttributeValue> | undefined;
  const rawAttributes = field(body, 'attributes');
  if (rawAttributes) {
    const parsed = parseAttributesField(ctx.config, flow, rawAttributes);
    if (!parsed.ok) {
      return fail(
        request,
        reply,
        parsed.reason === 'malformed'
          ? malformedAttributes()
          : attributeValidationFailed(parsed.invalid),
      );
    }
    attributes = parsed.values as Record<string, CustomAttributeValue>;
  }

  let passwordHash: string | undefined;
  // An emailOtp app never uses a password, so one sent at start is ignored rather than stored.
  const password = usesEmailOtp(ctx.config, clientId) ? undefined : field(body, 'password');
  if (password) {
    const problem = checkPasswordPolicy(password);
    if (problem) return fail(request, reply, passwordPolicyError(problem));
    passwordHash = hashPassword(password);
  }

  sendJson(reply, {
    continuation_token: ctx.tokens.issue({
      flow: 'signup',
      step: 'started',
      clientId,
      flowId: newFlowId(),
      email,
      ...(passwordHash !== undefined ? { passwordHash } : {}),
      ...(attributes !== undefined ? { attributes } : {}),
    }),
  });
}

export async function handleSignUpChallenge(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const offered = readOfferedChallengeTypes(request, reply, body);
  if (!offered) return;

  const clientId = client.app.appId;
  const state = openToken(ctx, request, reply, body, clientId, 'invalid_grant');
  if (!state) return;
  if (!inSteps<SignUpState>(state, 'signup', ['started', 'oob', 'password_required'])) {
    return fail(request, reply, wrongStep());
  }

  if (state.step === 'password_required') {
    if (!offered.has('password')) return sendRedirect(reply);
    return sendJson(reply, { challenge_type: 'password', continuation_token: reissue(ctx, state) });
  }

  // `started` or `oob`: send a code. Calling again with the newest token is a resend.
  if (!offered.has('oob')) return sendRedirect(reply);
  const code = await sendOobCode(ctx, request, reply, {
    requestType: 'signUp',
    to: state.email,
    clientId,
  });
  if (code === undefined) return;
  const codeHash = hashNativeCode(state.email, code, 'signup');
  ctx.latestCodes.remember(state.flowId, codeHash);
  sendJson(reply, oobChallengeBody(reissue(ctx, state, { step: 'oob', codeHash }), state.email));
}

export async function handleSignUpContinue(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = bodyOf(request);
  const client = resolveNativeClient(ctx.store, ctx.config, body);
  if ('failure' in client) return fail(request, reply, client.failure);

  const clientId = client.app.appId;
  const state = openToken(ctx, request, reply, body, clientId, 'invalid_request');
  if (!state) return;
  if (state.flow !== 'signup') return fail(request, reply, wrongStep());

  const grantType = field(body, 'grant_type');
  if (!grantType) return fail(request, reply, missingParam('grant_type'));

  const flow = signUpFlowFor(ctx.config, clientId);
  switch (grantType) {
    case 'oob': {
      if (state.step !== 'oob') return fail(request, reply, wrongStep());
      const oob = field(body, 'oob');
      if (!oob) return fail(request, reply, missingParam('oob'));
      if (!codeIsCurrent(ctx, state, oob)) return fail(request, reply, invalidOob());
      // The code is single-use: the steps after it carry fresh tokens that hold no code.
      ctx.latestCodes.consume(state.flowId);
      return advance(ctx, request, reply, flow, state);
    }
    case 'password': {
      if (state.step !== 'password_required') return fail(request, reply, wrongStep());
      const password = field(body, 'password');
      if (!password) return fail(request, reply, missingParam('password'));
      const problem = checkPasswordPolicy(password);
      if (problem) return fail(request, reply, passwordPolicyError(problem));
      return advance(ctx, request, reply, flow, { ...state, passwordHash: hashPassword(password) });
    }
    case 'attributes': {
      if (state.step !== 'attributes_required') return fail(request, reply, wrongStep());
      const raw = field(body, 'attributes');
      if (!raw) return fail(request, reply, missingParam('attributes'));
      const parsed = parseAttributesField(ctx.config, flow, raw);
      if (!parsed.ok) {
        return fail(
          request,
          reply,
          parsed.reason === 'malformed'
            ? malformedAttributes()
            : attributeValidationFailed(parsed.invalid, reissue(ctx, state)),
        );
      }
      return advance(ctx, request, reply, flow, {
        ...state,
        attributes: {
          ...state.attributes,
          ...(parsed.values as Record<string, CustomAttributeValue>),
        },
      });
    }
    default:
      return fail(request, reply, unsupportedGrant(grantType));
  }
}

/**
 * Move the sign-up on from `state`: ask for the password, then for the attributes, still missing,
 * else create the account. The final step checks for an existing user first, so a replay answers
 * `user_already_exists` and never creates a second account.
 */
async function advance(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  reply: FastifyReply,
  flow: ResolvedUserFlow,
  state: SignUpState,
): Promise<void> {
  if (emailTaken(ctx.store, state.email)) return fail(request, reply, userAlreadyExists());

  if (signUpCollectsPassword(ctx.config, state.clientId) && !state.passwordHash) {
    return fail(
      request,
      reply,
      credentialRequired(reissue(ctx, state, { step: 'password_required' })),
    );
  }

  let attributes = state.attributes ?? {};
  const { missing } = validateAttributes(flow, attributes);
  if (missing.length > 0) {
    // OnAttributeCollectionStart: when the sign-up first asks for attributes. Prefill values have no
    // native equivalent (the app renders its own form), so only a block or a failure matters.
    if (state.step !== 'attributes_required') {
      const started = await attributeCollectionStart(ctx, request, state, flow);
      if (started !== undefined) return fail(request, reply, started);
    }
    return fail(
      request,
      reply,
      attributesRequired(
        reissue(ctx, state, { step: 'attributes_required' }),
        requiredAttributes(ctx.config, flow, missing),
      ),
    );
  }

  // OnAttributeCollectionSubmit: every attribute is present; the receiver may change them.
  const submitted = await attributeCollectionSubmit(ctx, request, state, flow, attributes);
  if ('error' in submitted) return fail(request, reply, submitted.error);
  attributes = submitted.attributes;

  try {
    const user = createUserFromFlow(ctx.store, ctx.config, flow, {
      email: state.email,
      attributes,
      ...(state.passwordHash ? { passwordHash: state.passwordHash } : {}),
    });
    sendJson(reply, {
      continuation_token: ctx.tokens.issue({
        flow: 'signup',
        step: 'completed',
        clientId: state.clientId,
        flowId: state.flowId,
        email: state.email,
        userId: user.id,
      }),
    });
  } catch (err) {
    if (err instanceof UserAlreadyExistsError) return fail(request, reply, userAlreadyExists());
    if (err instanceof InvalidEmailError) return fail(request, reply, invalidUsername());
    if (err instanceof UserFlowAttributesError) {
      return fail(
        request,
        reply,
        attributeValidationFailed(
          [...err.invalid, ...err.missing].map((name) => {
            const attr = flow.attributes.find((a) => a.name === name);
            return attr ? attributeWireName(ctx.config, attr) : name;
          }),
          // The client resubmits the attributes; on the oob path the token is still at `oob`.
          reissue(ctx, state, { step: 'attributes_required' }),
        ),
      );
    }
    throw err;
  }
}

// ---- OnAttributeCollectionStart / OnAttributeCollectionSubmit ------------------------------------

function calloutContext(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  state: SignUpState,
  flow: ResolvedUserFlow,
  values: AttributeCollectionContext['values'],
): AttributeCollectionContext | undefined {
  const callout = ctx.attributeCollection;
  if (!callout || !callout.appliesTo(state.clientId)) return undefined;
  const client = ctx.store.apps.getByAppId(state.clientId);
  if (!client) return undefined;
  return {
    tenantId: ctx.config.tenantId,
    config: ctx.config,
    client,
    email: state.email,
    attributes: flow.attributes,
    values,
    clientIp: request.ip,
    locale: primaryLanguageTag(request.headers['accept-language']),
    correlationId: correlationId(request),
  };
}

/** The error that ends the sign-up for a Start/Submit outcome that blocks or failed, else `undefined`. */
function stopError(outcome: StartOutcome | SubmitOutcome): NativeErrorPreset | undefined {
  if (outcome.kind === 'block') return signUpBlocked(outcome.message);
  if (outcome.kind === 'failed') return codeSendFailed(outcome.errorCode);
  return undefined;
}

async function attributeCollectionStart(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  state: SignUpState,
  flow: ResolvedUserFlow,
): Promise<NativeErrorPreset | undefined> {
  const callout = ctx.attributeCollection;
  if (!callout?.hasStart) return undefined;
  const context = calloutContext(ctx, request, state, flow, {});
  if (!context) return undefined;
  return stopError(await callout.start(context));
}

async function attributeCollectionSubmit(
  ctx: NativeAuthContext,
  request: FastifyRequest,
  state: SignUpState,
  flow: ResolvedUserFlow,
  attributes: Record<string, CustomAttributeValue>,
): Promise<{ attributes: Record<string, CustomAttributeValue> } | { error: NativeErrorPreset }> {
  const callout = ctx.attributeCollection;
  if (!callout?.hasSubmit) return { attributes };
  const context = calloutContext(ctx, request, state, flow, attributes);
  if (!context) return { attributes };
  const outcome = await callout.submit(context);
  const stop = stopError(outcome);
  if (stop) return { error: stop };
  if (outcome.kind === 'validationError') {
    const names = Object.keys(outcome.attributeErrors);
    const wire = (name: string): string => {
      const attr = flow.attributes.find((a) => a.name === name);
      return attr ? attributeWireName(ctx.config, attr) : name;
    };
    return {
      error: attributeValidationFailed(
        names.map(wire),
        // The client resubmits the attributes with this token.
        reissue(ctx, state, { step: 'attributes_required' }),
        Object.fromEntries(names.map((n) => [wire(n), outcome.attributeErrors[n] ?? ''])),
        outcome.message,
      ),
    };
  }
  if (outcome.kind === 'modify') return { attributes: { ...attributes, ...outcome.values } };
  return { attributes };
}
