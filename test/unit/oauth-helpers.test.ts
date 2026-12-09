import { describe, expect, it } from 'vitest';
import {
  buildOAuthError,
  entraTimestamp,
  type OAuthErrorCode,
} from '../../src/identity/oauthErrors.js';
import { createAuthStateSigner, type AuthorizeState } from '../../src/identity/authState.js';

/**
 * Unit tests for the canonical OAuth error helper (#6, reused by #7/#8/#15) and the signed
 * transient-state used to carry the authorize request across the interactive sign-in POST.
 */

describe('buildOAuthError (canonical AADSTS-style shape)', () => {
  it('emits error/error_description/error_codes/timestamp/trace_id/correlation_id', () => {
    const body = buildOAuthError({ error: 'invalid_grant', description: 'Code expired.' });
    expect(body.error).toBe('invalid_grant');
    expect(body.error_description.startsWith('Code expired.\r\nTrace ID: ')).toBe(true);
    expect(Array.isArray(body.error_codes)).toBe(true);
    expect(body.error_codes.length).toBeGreaterThan(0);
    expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/);
    expect(body.trace_id).toMatch(/[0-9a-f-]{36}/);
    expect(body.correlation_id).toMatch(/[0-9a-f-]{36}/);
  });

  it('maps each error code to a default AADSTS numeric code', () => {
    const codes: OAuthErrorCode[] = [
      'invalid_request',
      'invalid_client',
      'invalid_grant',
      'unsupported_grant_type',
      'invalid_scope',
    ];
    for (const error of codes) {
      const body = buildOAuthError({ error, description: 'x' });
      expect(body.error).toBe(error);
      expect(typeof body.error_codes[0]).toBe('number');
    }
  });

  it('echoes a provided correlation id and allows overriding error_codes', () => {
    const body = buildOAuthError({
      error: 'invalid_client',
      description: 'x',
      correlationId: 'corr-123',
      errorCodes: [7000215, 7000222],
    });
    expect(body.correlation_id).toBe('corr-123');
    expect(body.error_codes).toEqual([7000215, 7000222]);
  });
});

describe('buildOAuthError trace suffix', () => {
  it('appends the Trace ID / Correlation ID / Timestamp lines, equal to the body fields', () => {
    const body = buildOAuthError({ error: 'invalid_grant', description: 'Code expired.' });
    expect(body.error_description).toBe(
      `Code expired.\r\nTrace ID: ${body.trace_id}\r\nCorrelation ID: ${body.correlation_id}\r\nTimestamp: ${body.timestamp}`,
    );
  });

  it('honours a passed traceId and correlationId', () => {
    const body = buildOAuthError({
      error: 'invalid_grant',
      description: 'x',
      traceId: 'trace-1',
      correlationId: 'corr-1',
    });
    expect(body.trace_id).toBe('trace-1');
    expect(body.correlation_id).toBe('corr-1');
    expect(body.error_description).toBe(
      `x\r\nTrace ID: trace-1\r\nCorrelation ID: corr-1\r\nTimestamp: ${body.timestamp}`,
    );
  });

  it('entraTimestamp is YYYY-MM-DD HH:MM:SSZ without a fraction', () => {
    expect(entraTimestamp(new Date('2026-12-06T09:08:07.654Z'))).toBe('2026-12-06 09:08:07Z');
    expect(entraTimestamp()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/);
  });
});

describe('buildOAuthError suberror', () => {
  it('emits suberror only when set', () => {
    const withSub = buildOAuthError({
      error: 'invalid_grant',
      description: 'x',
      suberror: 'invalid_oob_value',
    });
    expect(withSub.suberror).toBe('invalid_oob_value');
    const without = buildOAuthError({ error: 'invalid_grant', description: 'x' });
    expect(Object.keys(without)).toEqual([
      'error',
      'error_description',
      'error_codes',
      'timestamp',
      'trace_id',
      'correlation_id',
    ]);
  });

  it('spreads extra fields last, and only when set', () => {
    const body = buildOAuthError({
      error: 'attributes_required',
      description: 'x',
      extra: { continuation_token: 't', required_attributes: [{ name: 'a' }] },
    });
    expect(Object.keys(body)).toEqual([
      'error',
      'error_description',
      'error_codes',
      'timestamp',
      'trace_id',
      'correlation_id',
      'continuation_token',
      'required_attributes',
    ]);
    expect(body).toMatchObject({ continuation_token: 't', required_attributes: [{ name: 'a' }] });
  });

  it('knows the sign-up codes (provisional AADSTS numbers)', () => {
    const codes: Record<string, number> = {
      credential_required: 55103,
      attributes_required: 55106,
      user_already_exists: 1003037,
    };
    for (const [error, code] of Object.entries(codes)) {
      const body = buildOAuthError({ error: error as OAuthErrorCode, description: 'x' });
      expect(body.error_codes).toEqual([code]);
    }
  });

  it('maps user_not_found to 400 / AADSTS50034', () => {
    const body = buildOAuthError({ error: 'user_not_found', description: 'x' });
    expect(body.error_codes).toEqual([50034]);
  });
});

describe('createAuthStateSigner', () => {
  const sample: AuthorizeState = {
    clientId: 'cccccccc-0000-0000-0000-000000000001',
    redirectUri: 'https://localhost:3000',
    scope: 'openid profile',
    responseMode: 'query',
    resource: null,
    scopes: ['openid', 'profile'],
    state: 'abc',
    nonce: 'n1',
  };

  it('round-trips a signed state', () => {
    const signer = createAuthStateSigner();
    const token = signer.sign(sample);
    expect(signer.verify(token)).toEqual(sample);
  });

  it('rejects a tampered payload', () => {
    const signer = createAuthStateSigner();
    const token = signer.sign(sample);
    const [payload, sig] = token.split('.');
    const forged = `${payload}x.${sig}`;
    expect(signer.verify(forged)).toBeUndefined();
  });

  it('rejects a state signed with a different key', () => {
    const a = createAuthStateSigner();
    const b = createAuthStateSigner();
    expect(b.verify(a.sign(sample))).toBeUndefined();
  });

  it('rejects malformed tokens', () => {
    const signer = createAuthStateSigner();
    expect(signer.verify('no-dot')).toBeUndefined();
    expect(signer.verify('.justdot')).toBeUndefined();
    expect(signer.verify('')).toBeUndefined();
  });
});
