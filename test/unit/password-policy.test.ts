import { describe, expect, it } from 'vitest';
import {
  checkPasswordPolicy,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../../src/identity/passwordPolicy.js';

const LOWER = 'abcd';
const UPPER = 'ABCD';
const DIGIT = '1234';
const SYMBOL = '!@#$';

/** A string of exactly `length` characters that cycles through the fragments, one character each. */
function build(length: number, ...fragments: string[]): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    const fragment = fragments[i % fragments.length]!;
    out += fragment[Math.floor(i / fragments.length) % fragment.length]!;
  }
  return out;
}

describe('checkPasswordPolicy', () => {
  it('exposes the documented limits', () => {
    expect(PASSWORD_MIN_LENGTH).toBe(8);
    expect(PASSWORD_MAX_LENGTH).toBe(256);
  });

  it('checks the length boundaries 7 / 8 / 256 / 257', () => {
    expect(checkPasswordPolicy(build(7, LOWER, UPPER, DIGIT))).toBe('too_short');
    expect(checkPasswordPolicy(build(8, LOWER, UPPER, DIGIT))).toBeNull();
    expect(checkPasswordPolicy(build(256, LOWER, UPPER, DIGIT))).toBeNull();
    expect(checkPasswordPolicy(build(257, LOWER, UPPER, DIGIT))).toBe('too_long');
  });

  it('rejects every two-class combination as too weak', () => {
    const classes = [LOWER, UPPER, DIGIT, SYMBOL];
    for (let i = 0; i < classes.length; i++) {
      for (let j = i + 1; j < classes.length; j++) {
        expect(checkPasswordPolicy(build(12, classes[i]!, classes[j]!))).toBe('too_weak');
      }
    }
  });

  it('rejects a single class as too weak', () => {
    for (const c of [LOWER, UPPER, DIGIT, SYMBOL]) {
      expect(checkPasswordPolicy(build(12, c))).toBe('too_weak');
    }
  });

  it('accepts every three-class combination and all four classes', () => {
    const classes = [LOWER, UPPER, DIGIT, SYMBOL];
    for (let skip = 0; skip < classes.length; skip++) {
      const three = classes.filter((_, i) => i !== skip);
      expect(checkPasswordPolicy(build(12, ...three))).toBeNull();
    }
    expect(checkPasswordPolicy(build(12, ...classes))).toBeNull();
  });

  it('checks the length before the classes', () => {
    expect(checkPasswordPolicy(build(7, LOWER, UPPER, DIGIT, SYMBOL))).toBe('too_short');
    expect(checkPasswordPolicy(build(257, LOWER))).toBe('too_long');
  });

  it('counts any other character, including spaces and non-ASCII, as a symbol', () => {
    expect(checkPasswordPolicy(`${LOWER}${DIGIT} ${LOWER}`)).toBeNull();
    expect(checkPasswordPolicy(`${LOWER}${DIGIT}é${LOWER}`)).toBeNull();
  });
});
