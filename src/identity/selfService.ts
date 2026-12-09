import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { CustomAttributeDataType } from '../config/customAttributes.js';
import type { ResolvedFlowAttribute, ResolvedUserFlow } from '../config/directoryFile.js';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/store.js';
import { isFederatedOnly, type CustomAttributeValue, type User } from '../store/types.js';
import type { SignedStateSigner } from './authState.js';
import type { MfaCodeLedger } from './mfaHosted.js';
import type {
  AttributeCollectionCallout,
  AttributeCollectionContext,
} from './attributeCollectionCallout.js';
import type { CodeDelivery } from './codeDelivery.js';
import { customExtensionErrorDescription } from './customExtension.js';
import {
  checkPasswordPolicy,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type PasswordPolicyReason,
} from './passwordPolicy.js';
import {
  renderErrorPage,
  renderNewPassword,
  renderSelfServiceEmail,
  renderSignUpExists,
  renderSignUpProfile,
  renderVerifyCode,
  SIGNIN_FIELDS,
  SS_FIELDS,
  type ProfileField,
  type SelfServicePageOptions,
} from './signinPage.js';
import {
  createUserFromFlow,
  DEFAULT_USER_FLOW,
  emailTaken,
  flowForApp,
  InvalidEmailError,
  signUpCollectsPassword,
  UserAlreadyExistsError,
  UserFlowAttributesError,
  validateAttributes,
} from './userFlows.js';

/**
 * Self-service sign-up and password reset (specs `2026-12-05_40-external-id-self-service-signup`, `2026-12-05_40-external-id-password-reset`):
 * a small POST state machine on `/authorize` — e-mail → (sign-up: duplicate check | reset: account
 * lookup) → simulated e-mail code → (sign-up: profile + create user | reset: new password) → complete
 * the original authorize request. The emulator never sends e-mail: the code is shown on
 * the page ("Simulated e-mail" panel) and logged.
 *
 * State: the original authorize snapshot travels in `__el_state` (verified by the caller, client +
 * redirect URI re-checked at every step). The flow's own state travels in a second HMAC-signed
 * field `__el_ss` ({@link SelfServiceState}). Its `step` marker is `code` when issued by the e-mail
 * step and becomes `verified` ONLY in the code-check branch below, so a state signed at the e-mail
 * step can never reach the profile step. The e-mail comes from the signed state, never from the
 * form, after the e-mail step.
 */

/** Verification-code lifetime. */
export const CODE_TTL_MS = 10 * 60 * 1000;
/** Lifetime of the whole `__el_ss` state (one sign-up attempt). */
export const STATE_TTL_MS = 15 * 60 * 1000;

/** Error shown for a missing, tampered, wrong-flow or wrong-step `__el_ss`. */
const UNVERIFIED = 'The request could not be verified. Please restart sign-in.';

/** Self-service flow kinds. */
export type SelfServiceFlow = 'signup' | 'reset';

/** Signed `__el_ss` payload. */
export interface SelfServiceState {
  flow: SelfServiceFlow;
  /** Id of the attempt: the key of its single-use code in the ledger (a resend keeps it). */
  fid: string;
  /** Normalized (trimmed, lower-cased) e-mail address. */
  email: string;
  /** Epoch ms after which the whole state is rejected. */
  exp: number;
  /** `code`: waiting for the code. `verified`: set only by the code-check branch. */
  step: 'code' | 'verified';
  /** SHA-256 binding the issued code to flow + e-mail (see {@link hashCode}; not secret). */
  codeHash: string;
  /** Epoch ms after which the code is no longer accepted. */
  codeExp: number;
  /** Reset flow only: the account whose password is being reset. */
  userId?: string;
}

/** A random `length`-digit code (default 6, zero-padded), from a CSPRNG. */
export function generateCode(length = 6): string {
  return randomInt(0, 10 ** length)
    .toString()
    .padStart(length, '0');
}

/**
 * SHA-256 (hex) of a code, bound to the flow and e-mail it was issued for. This is NOT a secrecy
 * measure: the code is displayed on the page by design, and an unsalted hash of a 10^6 code space is
 * trivially reversible. It only binds code ↔ flow ↔ e-mail so a code cannot be replayed elsewhere.
 */
export function hashCode(flow: SelfServiceFlow, email: string, code: string): string {
  return createHash('sha256').update(`${flow}\n${email}\n${code}`, 'utf8').digest('hex');
}

/** Outcome of checking a submitted code against the signed state. */
export function checkCode(
  state: SelfServiceState,
  submitted: string,
  now: number,
): 'ok' | 'wrong' | 'expired' {
  if (now > state.codeExp) return 'expired';
  return hashCode(state.flow, state.email, submitted.trim()) === state.codeHash ? 'ok' : 'wrong';
}

/** Whether password reset is offered: it needs password mode (`REQUIRE_PASSWORD`) and `PASSWORD_RESET`. */
export function isPasswordResetEnabled(
  config: Pick<Config, 'requirePassword' | 'passwordReset'>,
): boolean {
  return config.requirePassword && config.passwordReset;
}

const PASSWORD_MESSAGES: Record<PasswordPolicyReason, string> = {
  too_short: `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`,
  too_long: `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`,
  too_weak:
    'Password must contain 3 of the following: a lowercase letter, an uppercase letter, a number, a symbol.',
};

/** Password policy for the password-mode sign-up. Returns an error message, or `null` when valid. */
export function validatePassword(password: string, confirm: string): string | null {
  const problem = checkPasswordPolicy(password);
  if (problem !== null) return PASSWORD_MESSAGES[problem];
  if (password !== confirm) return 'The passwords do not match.';
  return null;
}

/** Trim + lower-case an e-mail address. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Very small plausibility check (one `@`, no whitespace) — enough for a dev emulator. */
export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+$/.test(email);
}

/** Whether the user's UPN or mail equals the already lower-cased `lower`. */
function hasEmail(user: User, lower: string): boolean {
  return (
    user.userPrincipalName.toLowerCase() === lower || (user.mail ?? '').toLowerCase() === lower
  );
}

/** Find any user (enabled or not) whose UPN or mail equals `email`, case-insensitively. */
export function findUserByEmail(store: Store, email: string): User | undefined {
  const lower = email.toLowerCase();
  return store.users.list({ top: 100_000 }).find((u) => hasEmail(u, lower));
}

/**
 * Find the ENABLED local account whose UPN or mail equals `email`, case-insensitively (password
 * reset and e-mail OTP sign-in). A federated-only account signs in at its provider and is never
 * returned, so a federated twin never stands in for a disabled local account that owns the address.
 */
export function findEnabledUserByEmail(store: Store, email: string): User | undefined {
  const lower = email.toLowerCase();
  return store.users
    .list({ top: 100_000 })
    .find(
      (u) =>
        u.accountEnabled &&
        hasEmail(u, lower) &&
        !isFederatedOnly(store.users.listIdentities(u.id)),
    );
}

/** Default display name: "given surname". */
export function defaultDisplayName(givenName: string, surname: string): string {
  return `${givenName} ${surname}`.trim();
}

type Body = Record<string, unknown>;

const BUILT_IN_LABELS: Record<string, { label: string; autocomplete: string }> = {
  givenName: { label: 'Given name', autocomplete: 'given-name' },
  surname: { label: 'Surname', autocomplete: 'family-name' },
  displayName: { label: 'Display name', autocomplete: 'name' },
};

/** Form field name of a flow attribute: the legacy names for built-ins, `__el_attr_<Name>` else. */
function attributeInputName(attr: { name: string; custom: boolean }): string {
  if (attr.custom) return `${SS_FIELDS.attrPrefix}${attr.name}`;
  if (attr.name === 'givenName') return SS_FIELDS.given;
  if (attr.name === 'surname') return SS_FIELDS.surname;
  return SS_FIELDS.displayName;
}

/** What the profile step collected, as typed (`raw`) and as flow attribute values. */
interface ProfileInput {
  /** Echo values by form field name. */
  raw: Record<string, string>;
  /** Typed attribute values keyed by attribute name. */
  attributes: Record<string, CustomAttributeValue>;
}

/** Whether a checkbox's submitted (or echoed) value means checked. */
function isChecked(text: string): boolean {
  return text !== '' && text.toLowerCase() !== 'false';
}

/** The input a flow attribute is collected with. */
function fieldKind(dataType: CustomAttributeDataType): ProfileField['kind'] {
  switch (dataType) {
    case 'boolean':
      return 'checkbox';
    case 'int64':
      return 'number';
    default:
      return 'text';
  }
}

/**
 * Read the profile form. Without a flow: the original fields (given name, surname, display name).
 * With one: its attributes, strings trimmed, checkbox presence as boolean, integers parsed.
 */
function readProfile(flow: ResolvedUserFlow | undefined, body: Body): ProfileInput {
  if (flow === undefined) {
    const givenName = field(body, SS_FIELDS.given).trim();
    const surname = field(body, SS_FIELDS.surname).trim();
    const displayName = field(body, SS_FIELDS.displayName).trim();
    return {
      raw: {
        [SS_FIELDS.given]: givenName,
        [SS_FIELDS.surname]: surname,
        [SS_FIELDS.displayName]: displayName,
      },
      attributes: { givenName, surname },
    };
  }
  const raw: Record<string, string> = {};
  const attributes: Record<string, CustomAttributeValue> = {};
  for (const attr of flow.attributes) {
    const inputName = attributeInputName(attr);
    const text = field(body, inputName).trim();
    raw[inputName] = text;
    if (attr.dataType === 'boolean') {
      attributes[attr.name] = isChecked(text);
    } else if (attr.dataType === 'int64') {
      const n = Number(text);
      if (/^-?\d+$/.test(text) && Number.isSafeInteger(n)) attributes[attr.name] = n;
      else if (text !== '') attributes[attr.name] = text; // wrong type: rejected by validation
    } else if (text !== '') {
      attributes[attr.name] = text;
    }
  }
  return { raw, attributes };
}

/**
 * Why the profile cannot be accepted, or `null`. Without a flow, given name and surname are
 * required; with one, every flow attribute is (see `validateAttributes`).
 */
function profileProblem(
  flow: ResolvedUserFlow | undefined,
  attributes: Record<string, CustomAttributeValue>,
): string | null {
  if (flow === undefined) {
    return attributes.givenName && attributes.surname ? null : 'Enter your given name and surname.';
  }
  const labels = (names: string[]): string =>
    names.map((n) => BUILT_IN_LABELS[n]?.label ?? n).join(', ');
  const result = validateAttributes(flow, attributes);
  if (result.missing.length > 0) return `Enter a value for: ${labels(result.missing)}.`;
  if (result.invalid.length > 0) return `Enter a valid value for: ${labels(result.invalid)}.`;
  return null;
}

/** The profile inputs for `flow` (or the legacy given name / surname / optional display name). */
function profileFields(
  flow: ResolvedUserFlow | undefined,
  raw: Record<string, string>,
  errors: Record<string, string> = {},
): ProfileField[] {
  if (flow === undefined) {
    return [
      {
        inputName: SS_FIELDS.given,
        label: 'Given name',
        kind: 'text',
        required: true,
        value: raw[SS_FIELDS.given] ?? '',
        autocomplete: 'given-name',
        ...(errors.givenName ? { error: errors.givenName } : {}),
      },
      {
        inputName: SS_FIELDS.surname,
        label: 'Surname',
        kind: 'text',
        required: true,
        value: raw[SS_FIELDS.surname] ?? '',
        autocomplete: 'family-name',
        ...(errors.surname ? { error: errors.surname } : {}),
      },
      {
        inputName: SS_FIELDS.displayName,
        label: 'Display name',
        kind: 'text',
        required: false,
        value: raw[SS_FIELDS.displayName] ?? '',
        autocomplete: 'name',
        placeholder: 'Given name Surname',
        ...(errors.displayName ? { error: errors.displayName } : {}),
      },
    ];
  }
  return flow.attributes.map((attr) => {
    const inputName = attributeInputName(attr);
    const value = raw[inputName] ?? '';
    const builtIn = BUILT_IN_LABELS[attr.name];
    return {
      inputName,
      label: builtIn?.label ?? attr.name,
      kind: fieldKind(attr.dataType),
      required: true,
      value,
      checked: isChecked(value),
      ...(builtIn ? { autocomplete: builtIn.autocomplete } : {}),
      ...(errors[attr.name] ? { error: errors[attr.name] } : {}),
    };
  });
}

function field(body: Body, name: string): string {
  const v = body[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return '';
}

/** What the HTTP layer should do after a step. */
export type SelfServiceOutcome =
  | { kind: 'html'; status: number; html: string }
  /** The user is created and ready: complete the original sign-in. */
  | { kind: 'signedIn'; user: User }
  /** Go back to the normal sign-in page, using `hint` as the login hint. */
  | { kind: 'signIn'; hint: string };

export interface SelfServiceDeps {
  store: Store;
  config: Config;
  /** Signer for `__el_ss`. */
  signer: SignedStateSigner<SelfServiceState>;
  /** The one code each live sign-up / reset attempt accepts; a code is consumed when it verifies. */
  codes: MfaCodeLedger;
  /** Epoch ms. */
  now: () => number;
  /** Code delivery seam (logs the simulated e-mail and records it in the outbox). */
  deliver: CodeDelivery['deliverCode'];
  /** The OnAttributeCollectionStart / Submit callouts, when configured. */
  attributeCollection?: AttributeCollectionCallout | undefined;
}

/** Everything about the page chrome that is the same for every step. */
export interface SelfServiceBase {
  actionPath: string;
  /** The (already verified) `__el_state` token to carry along. */
  signedState: string;
  appName: string;
  continueTo: string;
  tenantId: string;
  issuer: string;
  /** The application the flow belongs to (recorded with the delivered code). */
  clientId: string;
  /** Whether self-service sign-up is enabled (the e-mail OTP page then offers "Create one"). */
  selfServiceSignUp?: boolean | undefined;
  /** Primary language tag of the request, when known. */
  locale?: string | undefined;
  /** Client IP of the request, when known (sent to the OTP callout). */
  clientIp?: string | undefined;
  /** Request correlation id, when known (sent to the OTP callout). */
  correlationId?: string | undefined;
}

function html(status: number, body: string): SelfServiceOutcome {
  return { kind: 'html', status, html: body };
}

/** The 400 "Invalid request" error page with `message`. */
function invalidRequest(base: SelfServiceBase, message: string): SelfServiceOutcome {
  return html(
    400,
    renderErrorPage({
      title: 'Invalid request',
      message,
      tenantId: base.tenantId,
      issuer: base.issuer,
    }),
  );
}

/**
 * Run one self-service step for the (verified) authorize state. `body` is the parsed form POST.
 * The caller has already verified `__el_state` and re-validated client + redirect URI.
 */
export async function runSelfServiceStep(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  body: Body,
  loginHint: string,
  flow: SelfServiceFlow,
): Promise<SelfServiceOutcome> {
  const { store, config, signer } = deps;
  const now = deps.now();
  const step = field(body, SS_FIELDS.step);
  const page = (extra?: Partial<SelfServicePageOptions>): SelfServicePageOptions => ({
    ...base,
    flow,
    ...extra,
  });
  const reset = flow === 'reset';
  const failed = (message: string): SelfServiceOutcome => invalidRequest(base, message);

  if (step === 'signin') {
    // Password sign-in matches the UPN exactly, so hint with the matched account's stored UPN
    // (e.g. `Alice@Contoso.com`) rather than the lower-cased e-mail the user typed.
    const typed = normalizeEmail(field(body, SS_FIELDS.email));
    const matched = typed ? findUserByEmail(store, typed) : undefined;
    return { kind: 'signIn', hint: matched?.userPrincipalName ?? typed };
  }

  // First step: no state yet — ask for the e-mail (prefilled from the entry link / login_hint).
  if (step === '') {
    // The reset link is a button inside the sign-in form, so the typed username comes along.
    const hint =
      field(body, SS_FIELDS.email) ||
      (reset ? field(body, SIGNIN_FIELDS.username) : '') ||
      loginHint;
    return html(200, renderSelfServiceEmail({ ...page(), email: hint }));
  }

  if (step === 'email') {
    const typed = field(body, SS_FIELDS.email);
    const email = normalizeEmail(typed);
    if (!isPlausibleEmail(email)) {
      return html(
        200,
        renderSelfServiceEmail({
          ...page({ error: 'Enter a valid email address.' }),
          email: typed,
        }),
      );
    }
    if (reset) {
      const account = findEnabledUserByEmail(store, email);
      if (!account) {
        return html(
          200,
          renderSelfServiceEmail({
            ...page({ error: "We couldn't find an account with that email address." }),
            email: typed,
          }),
        );
      }
      return issueCode(deps, base, {
        flow,
        fid: randomUUID(),
        email,
        exp: now + STATE_TTL_MS,
        userId: account.id,
      });
    }
    if (emailTaken(store, email)) {
      return html(200, renderSignUpExists({ ...page(), email }));
    }
    return issueCode(deps, base, { flow, fid: randomUUID(), email, exp: now + STATE_TTL_MS });
  }

  // Every remaining step needs a valid, unexpired, correctly-signed `__el_ss`.
  const token = field(body, SS_FIELDS.ss);
  const state = token ? signer.verify(token) : undefined;
  if (
    !state ||
    state.flow !== flow ||
    typeof state.exp !== 'number' ||
    typeof state.fid !== 'string'
  ) {
    return failed(UNVERIFIED);
  }
  if (now > state.exp) {
    return failed('This session has expired. Please restart sign-in.');
  }

  if (step === 'resend') {
    if (state.step !== 'code') {
      return failed(UNVERIFIED);
    }
    return issueCode(deps, base, {
      flow,
      fid: state.fid,
      email: state.email,
      exp: state.exp,
      ...(state.userId !== undefined ? { userId: state.userId } : {}),
    });
  }

  if (step === 'code') {
    if (state.step !== 'code') {
      return failed(UNVERIFIED);
    }
    let result = checkCode(state, field(body, SS_FIELDS.code), now);
    // A code that already verified, or one a resend replaced, is as wrong as a mistyped one.
    if (result === 'ok' && !deps.codes.accepts(state.fid, state.codeHash)) result = 'wrong';
    if (result !== 'ok') {
      const error =
        result === 'expired'
          ? 'That code has expired. Select Resend code to get a new one.'
          : 'That code is incorrect. Select Resend code to get a new one.';
      return html(200, renderVerifyCode({ ...page({ error, ss: token }), email: state.email }));
    }
    deps.codes.consume(state.fid);
    // The only place a state becomes `verified`.
    const verified: SelfServiceState = { ...state, step: 'verified' };
    if (reset) {
      return html(
        200,
        renderNewPassword({ ...page({ ss: signer.sign(verified) }), email: state.email }),
      );
    }
    const profileFlow = flowForApp(config, base.clientId);
    const start = await collectionStart(deps, base, state.email, profileFlow);
    if ('stop' in start) return start.stop;
    return html(
      200,
      renderSignUpProfile({
        ...page({ ss: signer.sign(verified) }),
        email: state.email,
        fields: profileFields(profileFlow, start.raw),
        askPassword: signUpCollectsPassword(config, base.clientId),
      }),
    );
  }

  if (step === 'password' && reset) {
    if (state.step !== 'verified' || !state.userId) {
      return failed(UNVERIFIED);
    }
    const password = field(body, SS_FIELDS.password);
    const problem = validatePassword(password, field(body, SS_FIELDS.confirm));
    if (problem) {
      return html(
        200,
        renderNewPassword({ ...page({ error: problem, ss: token }), email: state.email }),
      );
    }
    const account = store.users.getById(state.userId);
    if (!account || !account.accountEnabled || account.tenantId !== config.tenantId) {
      return failed('That account is no longer available. Please restart sign-in.');
    }
    const updated = store.users.update(account.id, { password });
    return { kind: 'signedIn', user: updated ?? account };
  }

  if (step === 'profile' && !reset) {
    if (state.step !== 'verified') {
      return failed(UNVERIFIED);
    }
    const flow = flowForApp(config, base.clientId);
    const collectsPassword = signUpCollectsPassword(config, base.clientId);
    const password = field(body, SS_FIELDS.password);
    const confirm = field(body, SS_FIELDS.confirm);
    let { raw, attributes } = readProfile(flow, body);
    const rerender = (error: string, errors?: Record<string, string>): SelfServiceOutcome =>
      html(
        200,
        renderSignUpProfile({
          ...page({ error, ss: token }),
          email: state.email,
          fields: profileFields(flow, raw, errors),
          askPassword: collectsPassword,
        }),
      );
    const profileError = profileProblem(flow, attributes);
    if (profileError) return rerender(profileError);
    if (collectsPassword) {
      const problem = validatePassword(password, confirm);
      if (problem) return rerender(problem);
    }
    // OnAttributeCollectionSubmit: after the local validation, before the user is created.
    const submitted = await collectionSubmit(deps, base, state.email, flow, { raw, attributes });
    if (submitted.kind === 'stop') return submitted.outcome;
    if (submitted.kind === 'invalid') return rerender(submitted.message, submitted.errors);
    ({ raw, attributes } = submitted.profile);
    // Re-check duplicates: another sign-up may have claimed the address since the first step.
    const exists = (): SelfServiceOutcome =>
      html(200, renderSignUpExists({ ...page(), email: state.email }));
    if (emailTaken(store, state.email)) return exists();
    try {
      const user = createUserFromFlow(store, config, flow ?? DEFAULT_USER_FLOW, {
        email: state.email,
        attributes,
        // The e-mail step's rule (isPlausibleEmail) is authoritative for the hosted path.
        allowDotlessEmail: true,
        ...(collectsPassword ? { password } : {}),
      });
      const displayName = raw[SS_FIELDS.displayName];
      if (flow === undefined && displayName) {
        return { kind: 'signedIn', user: store.users.update(user.id, { displayName }) ?? user };
      }
      return { kind: 'signedIn', user };
    } catch (err) {
      if (err instanceof UserAlreadyExistsError) return exists();
      if (err instanceof InvalidEmailError) {
        return failed('That email address is not valid. Please restart sign-up.');
      }
      if (err instanceof UserFlowAttributesError) {
        return rerender('Check the values you entered and try again.');
      }
      throw err;
    }
  }

  return failed(UNVERIFIED);
}

/** Issue a fresh code for `partial`, deliver it and render the verify page. */
async function issueCode(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  partial: Pick<SelfServiceState, 'flow' | 'fid' | 'email' | 'exp' | 'userId'>,
): Promise<SelfServiceOutcome> {
  const now = deps.now();
  const code = generateCode();
  const state: SelfServiceState = {
    ...partial,
    step: 'code',
    codeHash: hashCode(partial.flow, partial.email, code),
    codeExp: now + CODE_TTL_MS,
  };
  const delivery = await deps.deliver({
    requestType: partial.flow === 'signup' ? 'signUp' : 'passwordReset',
    channel: 'email',
    to: partial.email,
    code,
    clientId: base.clientId,
    surface: 'hosted',
    ...(base.locale !== undefined ? { locale: base.locale } : {}),
    ...(base.clientIp !== undefined ? { clientIp: base.clientIp } : {}),
    ...(base.correlationId !== undefined ? { correlationId: base.correlationId } : {}),
  });
  if (!delivery.delivered) {
    return invalidRequest(base, 'We could not send the verification code. Please try again.');
  }
  deps.codes.remember(state.fid, state.codeHash, state.codeExp);
  return html(
    200,
    renderVerifyCode({
      ...base,
      flow: partial.flow,
      ss: deps.signer.sign(state),
      email: partial.email,
      code,
    }),
  );
}

// ---- OnAttributeCollectionStart / OnAttributeCollectionSubmit ------------------------------------

/** The attributes the profile step collects without a user flow (see {@link readProfile}). */
const LEGACY_ATTRIBUTES: readonly ResolvedFlowAttribute[] = [
  { name: 'givenName', dataType: 'string', custom: false },
  { name: 'surname', dataType: 'string', custom: false },
  { name: 'displayName', dataType: 'string', custom: false },
];

function profileAttributes(flow: ResolvedUserFlow | undefined): readonly ResolvedFlowAttribute[] {
  return flow?.attributes ?? LEGACY_ATTRIBUTES;
}

/** The callout when it is configured for `event` and applies to the app, else `undefined`. */
function calloutFor(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  event: 'start' | 'submit',
):
  | {
      callout: AttributeCollectionCallout;
      client: NonNullable<ReturnType<Store['apps']['getByAppId']>>;
    }
  | undefined {
  const callout = deps.attributeCollection;
  if (!callout || !(event === 'start' ? callout.hasStart : callout.hasSubmit)) return undefined;
  if (!callout.appliesTo(base.clientId)) return undefined;
  const client = deps.store.apps.getByAppId(base.clientId);
  return client ? { callout, client } : undefined;
}

function calloutContext(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  client: AttributeCollectionContext['client'],
  email: string,
  flow: ResolvedUserFlow | undefined,
  values: AttributeCollectionContext['values'],
): AttributeCollectionContext {
  return {
    tenantId: deps.config.tenantId,
    config: deps.config,
    client,
    email,
    attributes: profileAttributes(flow),
    values,
    clientIp: base.clientIp,
    locale: base.locale,
    correlationId: base.correlationId,
  };
}

/** The page of a callout that blocks the sign-up or failed (the sign-up cannot go on). */
function calloutStop(
  base: SelfServiceBase,
  outcome:
    | { kind: 'block'; title: string; message: string }
    | { kind: 'failed'; errorCode: number },
): SelfServiceOutcome {
  const block = outcome.kind === 'block';
  // provisional: Learn does not show the block page's HTTP status or the page for a failed callout
  return html(
    block ? 403 : 500,
    renderErrorPage({
      title: block ? outcome.title : 'Sign-up unavailable',
      message: block ? outcome.message : customExtensionErrorDescription(outcome.errorCode),
      tenantId: base.tenantId,
      issuer: base.issuer,
    }),
  );
}

/**
 * OnAttributeCollectionStart, before the profile page renders: the form's initial values (the
 * receiver's prefill, by form field name), or the page to show instead.
 */
async function collectionStart(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  email: string,
  flow: ResolvedUserFlow | undefined,
): Promise<{ raw: Record<string, string> } | { stop: SelfServiceOutcome }> {
  const found = calloutFor(deps, base, 'start');
  if (!found) return { raw: {} };
  const outcome = await found.callout.start(
    calloutContext(deps, base, found.client, email, flow, {}),
  );
  if (outcome.kind === 'block' || outcome.kind === 'failed') {
    return { stop: calloutStop(base, outcome) };
  }
  const raw: Record<string, string> = {};
  if (outcome.kind === 'prefill') {
    for (const attr of profileAttributes(flow)) {
      const value = outcome.values[attr.name];
      if (value !== undefined) raw[attributeInputName(attr)] = String(value);
    }
  }
  return { raw };
}

/**
 * OnAttributeCollectionSubmit, after the local validation and before the user is created: the
 * profile to create the user from (the receiver may have overwritten values), a validation error
 * to show on the form, or the page to show instead.
 */
async function collectionSubmit(
  deps: SelfServiceDeps,
  base: SelfServiceBase,
  email: string,
  flow: ResolvedUserFlow | undefined,
  profile: ProfileInput,
): Promise<
  | { kind: 'ok'; profile: ProfileInput }
  | { kind: 'invalid'; message: string; errors: Record<string, string> }
  | { kind: 'stop'; outcome: SelfServiceOutcome }
> {
  const found = calloutFor(deps, base, 'submit');
  if (!found) return { kind: 'ok', profile };
  const values: AttributeCollectionContext['values'] = { ...profile.attributes };
  if (flow === undefined) values.displayName = profile.raw[SS_FIELDS.displayName] ?? '';
  const outcome = await found.callout.submit(
    calloutContext(deps, base, found.client, email, flow, values),
  );
  switch (outcome.kind) {
    case 'block':
    case 'failed':
      return { kind: 'stop', outcome: calloutStop(base, outcome) };
    case 'validationError':
      return { kind: 'invalid', message: outcome.message, errors: outcome.attributeErrors };
    case 'continue':
      return { kind: 'ok', profile };
    case 'modify': {
      const raw = { ...profile.raw };
      const attributes = { ...profile.attributes, ...outcome.values };
      for (const attr of profileAttributes(flow)) {
        const value = outcome.values[attr.name];
        if (value !== undefined) raw[attributeInputName(attr)] = String(value);
      }
      // Without a flow the display name is not an attribute of the user (it is set after creation).
      if (flow === undefined) delete attributes.displayName;
      return { kind: 'ok', profile: { raw, attributes } };
    }
  }
}
