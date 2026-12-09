import { describe, expect, it } from 'vitest';
import { DirectoryFileError } from '../../src/config/directoryFile.js';
import { hashMfaCode, mfaCodeMatches, mfaMethodId, mfaPolicyFor } from '../../src/identity/mfa.js';
import { MFA_APP, PLAIN_APP, mfaDirectory } from '../helpers/mfaDirectory.js';

describe('userFlows[].mfa in the directory file', () => {
  it('resolves required and methods, defaulting methods to email', () => {
    expect(mfaDirectory({ required: true }).userFlows[0]!.mfa).toEqual({
      required: true,
      methods: ['email'],
    });
    expect(mfaDirectory({ required: false, methods: ['email'] }).userFlows[0]!.mfa).toEqual({
      required: false,
      methods: ['email'],
    });
    expect(mfaDirectory({}).userFlows[0]!.mfa).toEqual({ required: true, methods: ['email'] });
  });

  it('leaves the flow untouched when mfa is not set', () => {
    expect('mfa' in mfaDirectory(null).userFlows[0]!).toBe(false);
  });

  it('rejects sms (not emulated), an empty list and unknown keys', () => {
    expect(() => mfaDirectory({ methods: ['sms'] })).toThrow(DirectoryFileError);
    expect(() => mfaDirectory({ methods: [] })).toThrow(DirectoryFileError);
    expect(() => mfaDirectory({ required: true, extra: 1 })).toThrow(DirectoryFileError);
  });
});

describe('mfaPolicyFor', () => {
  it('applies to the apps of a flow with mfa.required only', () => {
    expect(mfaPolicyFor({ directory: mfaDirectory() }, MFA_APP)).toEqual({ methods: ['email'] });
    expect(mfaPolicyFor({ directory: mfaDirectory() }, MFA_APP.toUpperCase())).toBeDefined();
    expect(mfaPolicyFor({ directory: mfaDirectory() }, PLAIN_APP)).toBeUndefined();
    expect(mfaPolicyFor({ directory: mfaDirectory({ required: false }) }, MFA_APP)).toBeUndefined();
    expect(mfaPolicyFor({ directory: mfaDirectory(null) }, MFA_APP)).toBeUndefined();
    expect(mfaPolicyFor({ directory: undefined }, MFA_APP)).toBeUndefined();
  });
});

describe('MFA helpers', () => {
  it('method ids are stable GUID-shaped values per user', () => {
    const id = mfaMethodId('user-1', 'email');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(mfaMethodId('user-1', 'email')).toBe(id);
    expect(mfaMethodId('user-2', 'email')).not.toBe(id);
  });

  it('a code matches only for its user, ignoring surrounding whitespace', () => {
    const hash = hashMfaCode('u1', '123456');
    expect(mfaCodeMatches('u1', hash, ' 123456 ')).toBe(true);
    expect(mfaCodeMatches('u1', hash, '123457')).toBe(false);
    expect(mfaCodeMatches('u2', hash, '123456')).toBe(false);
  });
});
