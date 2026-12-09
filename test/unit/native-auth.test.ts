import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSealedStateCodec } from '../../src/identity/authState.js';
import {
  createCodeDelivery,
  primaryLanguageTag,
  type CodeDeliveryRequest,
  type CodeSender,
} from '../../src/identity/codeDelivery.js';
import {
  deliveryAddress,
  checkChallengeTypes,
  maskEmailLabel,
} from '../../src/identity/nativeAuth/common.js';
import {
  codeSendFailed,
  missingRedirect,
  unsupportedChallengeType,
} from '../../src/identity/nativeAuth/errors.js';
import { createLatestCodes } from '../../src/identity/nativeAuth/latestCode.js';
import {
  CONTINUATION_TTL_MS,
  codeMatches,
  createContinuationTokens,
  hashNativeCode,
  inSteps,
  type ChallengeType,
  type ContinuationState,
  type ResetState,
  type SignInState,
  type SignUpState,
} from '../../src/identity/nativeAuth/continuationToken.js';
import { chooseSignInMethod } from '../../src/identity/nativeAuth/signIn.js';
import type { FastifyInstance } from 'fastify';
import { registerTokenRoute } from '../../src/identity/token.js';
import { generateCode } from '../../src/identity/selfService.js';
import type { User, UserIdentity } from '../../src/store/types.js';

/** Unit tests for the native-authentication building blocks (spec 2026-12-05_40-external-id-native-auth). */

describe('createSealedStateCodec', () => {
  interface Snap {
    a: number;
    b: string;
  }
  const snap: Snap = { a: 1, b: 'two' };

  it('round-trips a snapshot', () => {
    const codec = createSealedStateCodec<Snap>();
    expect(codec.open(codec.seal(snap))).toEqual(snap);
  });

  it('seals the same snapshot to different tokens', () => {
    const codec = createSealedStateCodec<Snap>();
    expect(codec.seal(snap)).not.toBe(codec.seal(snap));
  });

  it('rejects a flipped byte, another key, another aad, truncation and garbage', () => {
    const key = randomBytes(32);
    const codec = createSealedStateCodec<Snap>(key);
    const token = codec.seal(snap);
    const raw = Buffer.from(token, 'base64url');
    for (const index of [0, 12, 28, raw.length - 1]) {
      const tampered = Buffer.from(raw);
      tampered[index] = tampered[index]! ^ 0x01;
      expect(codec.open(tampered.toString('base64url'))).toBeUndefined();
    }
    expect(createSealedStateCodec<Snap>(randomBytes(32)).open(token)).toBeUndefined();
    expect(createSealedStateCodec<Snap>(key, 'other-aad').open(token)).toBeUndefined();
    expect(codec.open(raw.subarray(0, 28).toString('base64url'))).toBeUndefined();
    expect(codec.open(raw.subarray(0, raw.length - 3).toString('base64url'))).toBeUndefined();
    expect(codec.open('')).toBeUndefined();
    expect(codec.open('not a token!')).toBeUndefined();
  });

  it('rejects a sealed value that is not a JSON object', () => {
    const codec = createSealedStateCodec<unknown>();
    expect(codec.open(codec.seal(42))).toBeUndefined();
    expect(codec.open(codec.seal('text'))).toBeUndefined();
    expect(codec.open(codec.seal(null))).toBeUndefined();
    expect(codec.open(codec.seal([1]))).toBeUndefined();
  });
});

describe('generateCode', () => {
  it('defaults to 6 digits and honours a length', () => {
    for (let i = 0; i < 50; i++) {
      expect(generateCode()).toMatch(/^\d{6}$/);
      expect(generateCode(8)).toMatch(/^\d{8}$/);
    }
  });
});

describe('createCodeDelivery', () => {
  const req = (over: Partial<CodeDeliveryRequest> = {}): CodeDeliveryRequest => ({
    requestType: 'signIn',
    channel: 'email',
    to: 'alice@contoso.com',
    code: '12345678',
    clientId: 'client-1',
    surface: 'native',
    ...over,
  });

  it('records delivered codes newest first and filters by recipient case-insensitively', async () => {
    const logs: string[] = [];
    let t = 0;
    const delivery = createCodeDelivery({ log: (m) => logs.push(m), now: () => (t += 1000) });
    await delivery.deliverCode(req({ code: '00000001' }));
    await delivery.deliverCode(req({ to: 'bob@contoso.com', code: '00000002' }));
    await delivery.deliverCode(req({ to: 'Alice@Contoso.com', code: '00000003' }));

    expect(delivery.outbox().map((e) => e.code)).toEqual(['00000003', '00000002', '00000001']);
    expect(delivery.outbox({ to: 'ALICE@contoso.com' }).map((e) => e.code)).toEqual([
      '00000003',
      '00000001',
    ]);
    expect(delivery.outbox({ to: 'alice' })).toEqual([]);
    const [newest] = delivery.outbox();
    expect(Object.keys(newest!).sort()).toEqual([
      'channel',
      'clientId',
      'code',
      'createdAt',
      'id',
      'requestType',
      'surface',
      'to',
    ]);
    expect(newest!.createdAt).toBe(new Date(3000).toISOString());
  });

  it('logs the simulated e-mail line', async () => {
    const logs: string[] = [];
    const delivery = createCodeDelivery({ log: (m) => logs.push(m) });
    await delivery.deliverCode(req());
    expect(logs).toEqual([
      '[simulated e-mail] verification code for alice@contoso.com: 12345678 (signIn, client client-1)',
    ]);
  });

  it('treats a throwing sender as a failed delivery, warns and records nothing', async () => {
    const logs: string[] = [];
    const warns: string[] = [];
    const sender: CodeSender = { send: () => Promise.reject(new Error('network down')) };
    const delivery = createCodeDelivery({
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
      sender,
    });
    await expect(delivery.deliverCode(req())).resolves.toEqual({
      delivered: false,
      reason: 'network down',
    });
    expect(delivery.outbox()).toEqual([]);
    expect(logs).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('network down');
  });

  it('keeps the last 100 entries and drops the oldest', async () => {
    const delivery = createCodeDelivery({ log: () => undefined });
    for (let i = 0; i < 105; i++) {
      await delivery.deliverCode(req({ code: String(i).padStart(8, '0') }));
    }
    const all = delivery.outbox();
    expect(all).toHaveLength(100);
    expect(all[0]!.code).toBe('00000104');
    expect(all[99]!.code).toBe('00000005');
  });

  it('returns the failure and records and logs nothing when the sender fails', async () => {
    const logs: string[] = [];
    const sender: CodeSender = {
      send: () => Promise.resolve({ delivered: false, reason: 'smtp down' }),
    };
    const delivery = createCodeDelivery({ log: (m) => logs.push(m), sender });
    await expect(delivery.deliverCode(req())).resolves.toEqual({
      delivered: false,
      reason: 'smtp down',
    });
    expect(delivery.outbox()).toEqual([]);
    expect(logs).toEqual([]);
  });
});

describe('primaryLanguageTag', () => {
  it('returns the first tag without quality', () => {
    expect(primaryLanguageTag('fr-FR,fr;q=0.9,en;q=0.8')).toBe('fr-FR');
    expect(primaryLanguageTag('en')).toBe('en');
    expect(primaryLanguageTag(['de-DE', 'en'])).toBe('de-DE');
  });

  it('returns undefined for a missing, empty or wildcard header', () => {
    expect(primaryLanguageTag(undefined)).toBeUndefined();
    expect(primaryLanguageTag('')).toBeUndefined();
    expect(primaryLanguageTag('*')).toBeUndefined();
  });
});

describe('createContinuationTokens', () => {
  const payload = {
    flow: 'signin' as const,
    step: 'initiated' as const,
    clientId: 'c1',
    flowId: 'f1',
    userId: 'u1',
    challengeTypes: ['password', 'redirect'] as ChallengeType[],
  };

  it('opens a token for the client it was issued to', () => {
    const tokens = createContinuationTokens();
    const opened = tokens.open(tokens.issue(payload), 'c1');
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.state).toMatchObject({ v: 1, ...payload });
  });

  it('rejects another client, garbage and a token from another key', () => {
    const tokens = createContinuationTokens();
    const token = tokens.issue(payload);
    expect(tokens.open(token, 'c2')).toEqual({ ok: false, reason: 'invalid' });
    expect(tokens.open('garbage', 'c1')).toEqual({ ok: false, reason: 'invalid' });
    expect(createContinuationTokens().open(token, 'c1')).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('expires after the lifetime and gives every issued token a fresh lifetime', () => {
    let now = 1_000_000;
    const tokens = createContinuationTokens({ now: () => now });
    const first = tokens.issue(payload);
    now += CONTINUATION_TTL_MS;
    expect(tokens.open(first, 'c1').ok).toBe(true);
    now += 1;
    expect(tokens.open(first, 'c1')).toEqual({ ok: false, reason: 'expired' });
    const second = tokens.issue(payload);
    expect(tokens.open(second, 'c1').ok).toBe(true);
  });
});

describe('createLatestCodes', () => {
  it('a later code replaces the earlier one of the same flow', () => {
    const codes = createLatestCodes();
    codes.remember('f1', 'h1');
    expect(codes.isLatest('f1', 'h1')).toBe(true);
    codes.remember('f1', 'h2');
    expect(codes.isLatest('f1', 'h1')).toBe(false);
    expect(codes.isLatest('f1', 'h2')).toBe(true);
    expect(codes.size).toBe(1);
  });

  it('a consumed code is refused, also for a flow with no record, until a resend', () => {
    const codes = createLatestCodes();
    codes.remember('f1', 'h1');
    codes.consume('f1');
    expect(codes.isLatest('f1', 'h1')).toBe(false);
    codes.consume('lost');
    expect(codes.isLatest('lost', 'h9')).toBe(false);
    expect(codes.isLatest('other', 'h9')).toBe(true);
    codes.remember('f1', 'h2');
    expect(codes.isLatest('f1', 'h2')).toBe(true);
    expect(codes.isLatest('f1', 'h1')).toBe(false);
  });

  it('keeps flows apart and accepts a flow with no record (fail-open)', () => {
    const codes = createLatestCodes();
    codes.remember('f1', 'h1');
    expect(codes.isLatest('f2', 'anything')).toBe(true);
    codes.remember('f2', 'h9');
    expect(codes.isLatest('f1', 'h1')).toBe(true);
  });

  it('forgets a record after the ttl', () => {
    let now = 1_000;
    const codes = createLatestCodes({ now: () => now, ttlMs: 500 });
    codes.remember('f1', 'h1');
    codes.remember('f1', 'h2');
    now += 500;
    expect(codes.isLatest('f1', 'h1')).toBe(false);
    now += 1;
    expect(codes.isLatest('f1', 'h1')).toBe(true);
  });

  it('evicts the oldest flow past maxFlows and prunes expired records on write', () => {
    let now = 0;
    const codes = createLatestCodes({ now: () => now, ttlMs: 100, maxFlows: 2 });
    codes.remember('f1', 'a');
    codes.remember('f2', 'b');
    codes.remember('f3', 'c');
    expect(codes.size).toBe(2);
    // f1 was evicted: its old code is accepted again (fail-open); f2 and f3 are still enforced.
    expect(codes.isLatest('f1', 'zzz')).toBe(true);
    expect(codes.isLatest('f2', 'zzz')).toBe(false);
    expect(codes.isLatest('f3', 'zzz')).toBe(false);
    // A rewrite moves a flow to the newest position.
    codes.remember('f2', 'b2');
    codes.remember('f4', 'd');
    expect(codes.isLatest('f3', 'zzz')).toBe(true);
    expect(codes.isLatest('f2', 'zzz')).toBe(false);
    // Expired records go on the next write.
    now += 101;
    codes.remember('f5', 'e');
    expect(codes.size).toBe(1);
  });
});

describe('createContinuationTokens: ttl override', () => {
  it('issues a token with its own lifetime', () => {
    let now = 1_000_000;
    const tokens = createContinuationTokens({ now: () => now });
    const state = {
      flow: 'reset' as const,
      step: 'verified' as const,
      clientId: 'c1',
      flowId: 'f1',
      userId: 'u1',
    };
    const short = tokens.issue(state, 600_000);
    const normal = tokens.issue(state);
    now += 600_000;
    expect(tokens.open(short, 'c1').ok).toBe(true);
    now += 1;
    expect(tokens.open(short, 'c1')).toEqual({ ok: false, reason: 'expired' });
    expect(tokens.open(normal, 'c1').ok).toBe(true);
  });
});

describe('createContinuationTokens: sign-up and reset states', () => {
  const key = randomBytes(32);
  const tokens = createContinuationTokens({ key });
  const forge = (state: Record<string, unknown>): string =>
    createSealedStateCodec<Record<string, unknown>>(
      key,
      'entra-local/native-auth/continuation/v1',
    ).seal({ v: 1, clientId: 'c1', flowId: 'f1', exp: Date.now() + 60_000, ...state });

  it('round-trips a sign-up state with a password hash and attributes', () => {
    const issued = {
      flow: 'signup' as const,
      step: 'attributes_required' as const,
      clientId: 'c1',
      flowId: 'f1',
      email: 'ann@example.dev',
      passwordHash: 'scrypt$x',
      attributes: { givenName: 'Ann', Terms: true, Points: 3 },
    };
    const opened = tokens.open(tokens.issue(issued), 'c1');
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.state).toMatchObject({ v: 1, ...issued });
  });

  it('round-trips a completed sign-up and a reset state', () => {
    const done = tokens.open(
      tokens.issue({
        flow: 'signup',
        step: 'completed',
        clientId: 'c1',
        flowId: 'f1',
        email: 'ann@example.dev',
        userId: 'u1',
      }),
      'c1',
    );
    expect(done.ok && done.state.flow === 'signup' && done.state.userId).toBe('u1');
    const reset = tokens.open(
      tokens.issue({ flow: 'reset', step: 'verified', clientId: 'c1', flowId: 'f1', userId: 'u1' }),
      'c1',
    );
    expect(reset.ok && reset.state.flow).toBe('reset');
  });

  it('refuses forged states that are malformed for their flow', () => {
    const bad: Record<string, unknown>[] = [
      { flow: 'signup', step: 'started' }, // no email
      { flow: 'signup', step: 'completed', email: 'a@b.dev' }, // completed without userId
      { flow: 'signup', step: 'initiated', email: 'a@b.dev' }, // sign-in step
      { flow: 'signup', step: 'started', email: 'a@b.dev', passwordHash: 7 },
      { flow: 'signup', step: 'started', email: 'a@b.dev', attributes: [] },
      { flow: 'signup', step: 'started', email: 'a@b.dev', codeHash: 7 },
      { flow: 'reset', step: 'started' }, // no userId
      { flow: 'reset', step: 'password', userId: 'u1' }, // sign-in step
      { flow: 'signin', step: 'started', userId: 'u1', challengeTypes: [] }, // sign-up step
      { flow: 'signin', step: 'oob', challengeTypes: [] }, // no userId
      { flow: 'signin', step: 'oob', userId: 'u1' }, // no challengeTypes
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: 'oob' }, // not a list
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: ['magic'] }, // unknown type
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: [7] },
      { flow: 'other', step: 'started', userId: 'u1' },
      // No or a non-string flowId, whatever the flow.
      { flow: 'reset', step: 'started', userId: 'u1', flowId: undefined },
      { flow: 'reset', step: 'started', userId: 'u1', flowId: 7 },
      { flow: 'signup', step: 'started', email: 'a@b.dev', flowId: undefined },
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: [], flowId: undefined },
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: [], v: 2 },
      { flow: 'signin', step: 'oob', userId: 'u1', challengeTypes: [], exp: 'soon' },
    ];
    for (const state of bad) {
      expect(tokens.open(forge(state), 'c1')).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(tokens.open(forge({ flow: 'reset', step: 'started', userId: 'u1' }), 'c1').ok).toBe(
      true,
    );
  });

  it('inSteps narrows by flow and step', () => {
    const signup = { flow: 'signup', step: 'oob', email: 'a@b.dev' } as SignUpState;
    const reset = { flow: 'reset', step: 'oob', userId: 'u1' } as ResetState;
    const signin = { flow: 'signin', step: 'oob', userId: 'u1' } as SignInState;
    expect(inSteps<SignUpState>(signup, 'signup', ['started', 'oob'])).toBe(true);
    expect(inSteps<SignUpState>(signup, 'signup', ['started'])).toBe(false);
    expect(inSteps<SignUpState>(reset, 'signup', ['started', 'oob'])).toBe(false);
    expect(inSteps<ResetState>(reset, 'reset', ['oob'])).toBe(true);
    expect(inSteps<SignInState>(signin, 'signin', ['oob'])).toBe(true);
    expect(inSteps<SignInState>(signup, 'signin', ['oob'])).toBe(false);
  });
});

describe('hashNativeCode / codeMatches', () => {
  const state = {
    v: 1 as const,
    flow: 'signin' as const,
    step: 'oob' as const,
    clientId: 'c1',
    flowId: 'f1',
    userId: 'u1',
    challengeTypes: ['oob', 'redirect'] as ChallengeType[],
    codeHash: hashNativeCode('u1', '12345678'),
    exp: 0,
  };

  it('hashes flow, user and code', () => {
    expect(hashNativeCode('u1', '12345678')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashNativeCode('u1', '12345678')).not.toBe(hashNativeCode('u2', '12345678'));
  });

  it('defaults to the sign-in flow and keeps the flows apart', () => {
    expect(hashNativeCode('u1', '12345678')).toBe(hashNativeCode('u1', '12345678', 'signin'));
    expect(hashNativeCode('u1', '12345678', 'reset')).not.toBe(hashNativeCode('u1', '12345678'));
    expect(hashNativeCode('u1', '12345678', 'signup')).not.toBe(
      hashNativeCode('u1', '12345678', 'reset'),
    );
  });

  it('uses the e-mail address as subject for sign-up and the user id otherwise', () => {
    const signup: ContinuationState = {
      v: 1,
      flow: 'signup',
      step: 'oob',
      clientId: 'c1',
      flowId: 'f1',
      email: 'ann@example.dev',
      codeHash: hashNativeCode('ann@example.dev', '12345678', 'signup'),
      exp: 0,
    };
    expect(codeMatches(signup, '12345678')).toBe(true);
    expect(codeMatches({ ...signup, email: 'bob@example.dev' }, '12345678')).toBe(false);
    const reset: ContinuationState = {
      v: 1,
      flow: 'reset',
      step: 'oob',
      clientId: 'c1',
      flowId: 'f1',
      userId: 'u1',
      codeHash: hashNativeCode('u1', '12345678', 'reset'),
      exp: 0,
    };
    expect(codeMatches(reset, '12345678')).toBe(true);
    // A sign-in code is not a reset code, even for the same user.
    expect(codeMatches({ ...reset, codeHash: hashNativeCode('u1', '12345678') }, '12345678')).toBe(
      false,
    );
  });

  it('matches the right code, trimmed, and nothing else', () => {
    expect(codeMatches(state, '12345678')).toBe(true);
    expect(codeMatches(state, '  12345678\n')).toBe(true);
    expect(codeMatches(state, '12345679')).toBe(false);
    expect(codeMatches(state, '')).toBe(false);
    const { codeHash: _hash, ...noHash } = state;
    void _hash;
    expect(codeMatches(noHash, '12345678')).toBe(false);
  });
});

describe('maskEmailLabel', () => {
  it('masks the middle of the local part and the domain, keeping the TLD', () => {
    expect(maskEmailLabel('alice@contoso.com')).toBe('a***e@co**o**.com');
    expect(maskEmailLabel('ab@contoso.com')).toBe('a***@co**o**.com');
    expect(maskEmailLabel('a@contoso.com')).toBe('a***@co**o**.com');
    expect(maskEmailLabel('otp.user@example.dev')).toBe('o***r@ex**p**.dev');
  });

  it('counts domain positions over non-dot characters and keeps the dots', () => {
    // ab.cdefgh -> a b . c d e f g h: keep a b, mask c d, keep e, mask f g, keep h.
    expect(maskEmailLabel('x@ab.cdefgh.org')).toBe('x***@ab.**e**h.org');
    expect(maskEmailLabel('x@a.b')).toBe('x***@a.b');
    expect(maskEmailLabel('x@localhost')).toBe('x***@lo**l**s*');
  });
});

describe('checkChallengeTypes', () => {
  it('splits on whitespace and returns the offered set', () => {
    const checked = checkChallengeTypes('password  oob\tredirect');
    expect('offered' in checked && [...checked.offered].sort()).toEqual([
      'oob',
      'password',
      'redirect',
    ]);
    const lone = checkChallengeTypes('  redirect ');
    expect('offered' in lone && [...lone.offered]).toEqual(['redirect']);
  });

  it('refuses an unknown type, checked before the missing redirect', () => {
    expect(checkChallengeTypes('password magic redirect')).toEqual({
      failure: unsupportedChallengeType(),
    });
    expect(checkChallengeTypes('password magic')).toEqual({
      failure: unsupportedChallengeType(),
    });
  });

  it('refuses a list without redirect', () => {
    expect(checkChallengeTypes('password oob')).toEqual({ failure: missingRedirect() });
    expect(checkChallengeTypes('')).toEqual({ failure: missingRedirect() });
  });
});

function user(over: Partial<User> = {}): User {
  return {
    id: 'u1',
    tenantId: 't',
    userPrincipalName: 'alice@contoso.com',
    displayName: 'Alice',
    givenName: null,
    surname: null,
    mail: null,
    accountEnabled: true,
    hasPassword: false,
    customAttributes: {},
    createdAt: 0,
    ...over,
  };
}

describe('deliveryAddress', () => {
  const identity: UserIdentity = {
    signInType: 'emailAddress',
    issuer: 'contoso.onmicrosoft.com',
    issuerAssignedId: 'id@contoso.com',
  };
  const nameIdentity: UserIdentity = {
    ...identity,
    signInType: 'userName',
    issuerAssignedId: 'driver01',
  };

  it('prefers mail, then an e-mail identity, then a UPN with @', () => {
    expect(deliveryAddress(user({ mail: 'm@contoso.com' }), [identity])).toBe('m@contoso.com');
    expect(deliveryAddress(user(), [nameIdentity, identity])).toBe('id@contoso.com');
    expect(deliveryAddress(user(), [nameIdentity])).toBe('alice@contoso.com');
    expect(deliveryAddress(user({ userPrincipalName: 'driver01' }), [nameIdentity])).toBeNull();
  });
});

describe('chooseSignInMethod', () => {
  const all = new Set(['password', 'oob', 'redirect']);
  const noPassword = new Set(['oob', 'redirect']);
  const noOob = new Set(['password', 'redirect']);
  const onlyRedirect = new Set(['redirect']);
  const withPw = user({ hasPassword: true });
  const noPw = user();

  it('lets the account decide and the offered list only gate', () => {
    const a = 'a@contoso.com';
    expect(chooseSignInMethod(withPw, a, all)).toBe('password');
    expect(chooseSignInMethod(withPw, null, all)).toBe('password');
    expect(chooseSignInMethod(withPw, a, noPassword)).toBe('redirect');
    expect(chooseSignInMethod(withPw, a, noOob)).toBe('password');
    expect(chooseSignInMethod(withPw, a, onlyRedirect)).toBe('redirect');
    expect(chooseSignInMethod(noPw, a, all)).toBe('oob');
    expect(chooseSignInMethod(noPw, a, noPassword)).toBe('oob');
    expect(chooseSignInMethod(noPw, a, noOob)).toBe('redirect');
    expect(chooseSignInMethod(noPw, null, all)).toBe('redirect');
    expect(chooseSignInMethod(noPw, a, onlyRedirect)).toBe('redirect');
  });
});

describe('registerTokenRoute extra grants', () => {
  it('refuses to replace a built-in grant', () => {
    expect(() =>
      registerTokenRoute({} as FastifyInstance, { refresh_token: () => undefined }),
    ).toThrow(/already registered/);
  });
});

describe('codeSendFailed', () => {
  it('is server_error 1100001 and names the inner extension code when known', () => {
    expect(codeSendFailed()).toEqual({
      error: 'server_error',
      errorCodes: [1100001],
      description: 'AADSTS1100001: Non-retryable error has occurred.',
    });
    expect(codeSendFailed(1003005).description).toBe(
      'AADSTS1100001: Non-retryable error has occurred. Custom extension error 1003005.',
    );
  });
});
