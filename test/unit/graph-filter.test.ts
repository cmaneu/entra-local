import { describe, expect, it } from 'vitest';
import { parseDirectory } from '../../src/config/directoryFile.js';
import type { Config } from '../../src/config/schema.js';
import { FilterError, parseUserFilter, type FilterSubject } from '../../src/graph/filter.js';
import type { User, UserIdentity } from '../../src/store/types.js';
import { directoryDoc, EXT_AGE, EXT_LOGIN, EXT_VISITS } from '../helpers/graphWrites.js';

const config = { directory: parseDirectory(directoryDoc(), 'd.json') } as Pick<Config, 'directory'>;

function subject(user: Partial<User> = {}, identities: UserIdentity[] = []): FilterSubject {
  return {
    user: {
      id: 'u1',
      tenantId: 't',
      userPrincipalName: 'Ann.Lee@example.dev',
      displayName: "Ann O'Lee",
      givenName: 'Ann',
      surname: null,
      mail: 'ann@example.dev',
      accountEnabled: true,
      hasPassword: true,
      customAttributes: {},
      createdAt: 0,
      ...user,
    },
    identities: () => identities,
  };
}

const matches = (filter: string, s: FilterSubject = subject()): boolean =>
  parseUserFilter(config, filter)(s);

function errorKind(filter: string): 'syntax' | 'unsupported' {
  try {
    parseUserFilter(config, filter);
  } catch (err) {
    if (err instanceof FilterError) return err.kind;
    throw err;
  }
  throw new Error(`expected ${filter} to be rejected`);
}

describe('$filter parser: property comparisons', () => {
  it('compares strings case-insensitively', () => {
    expect(matches("mail eq 'ANN@example.dev'")).toBe(true);
    expect(matches("userPrincipalName eq 'ann.lee@example.dev'")).toBe(true);
    expect(matches("mail eq 'other@example.dev'")).toBe(false);
    expect(matches("id eq 'U1'")).toBe(true);
    expect(matches("surname eq 'x'")).toBe(false);
  });

  it('un-escapes doubled quotes', () => {
    expect(matches("displayName eq 'Ann O''Lee'")).toBe(true);
    expect(matches("displayName eq 'Ann OLee'")).toBe(false);
  });

  it('handles accountEnabled', () => {
    expect(matches('accountEnabled eq true')).toBe(true);
    expect(matches('accountEnabled eq false')).toBe(false);
    expect(matches('accountEnabled eq false', subject({ accountEnabled: false }))).toBe(true);
  });

  it('handles extension attributes of each type', () => {
    const s = subject({
      customAttributes: { Login: 'Ann', VisitCount: 7, AgeConfirmation15: true },
    });
    expect(matches(`${EXT_LOGIN} eq 'ann'`, s)).toBe(true);
    expect(matches(`${EXT_VISITS} eq 7`, s)).toBe(true);
    expect(matches(`${EXT_VISITS} eq 8`, s)).toBe(false);
    expect(matches(`${EXT_AGE} eq true`, s)).toBe(true);
    expect(matches(`${EXT_LOGIN} eq 'ann'`)).toBe(false);
  });

  it('is case-insensitive for keywords and property names', () => {
    expect(matches("MAIL EQ 'ann@example.dev' AND accountenabled eq true")).toBe(true);
  });
});

describe('$filter parser: startswith, and/or, parentheses', () => {
  it('supports startswith', () => {
    expect(matches("startswith(displayName,'ann')")).toBe(true);
    expect(matches("startswith(mail, 'bob')")).toBe(false);
    expect(matches("startswith(surname,'a')")).toBe(false);
  });

  it('combines with and / or / parentheses', () => {
    expect(matches("mail eq 'x' or givenName eq 'Ann'")).toBe(true);
    expect(matches("mail eq 'x' and givenName eq 'Ann'")).toBe(false);
    expect(matches("(mail eq 'x' or givenName eq 'Ann') and accountEnabled eq true")).toBe(true);
    // and binds tighter than or
    expect(matches("givenName eq 'Ann' or mail eq 'x' and mail eq 'y'")).toBe(true);
  });
});

describe('$filter parser: identities/any', () => {
  const ids: UserIdentity[] = [
    { signInType: 'emailAddress', issuer: 'contoso.example', issuerAssignedId: 'a@b.com' },
    { signInType: 'userName', issuer: 'other.example', issuerAssignedId: 'ann' },
  ];

  it('matches issuerAssignedId and issuer in either order, any variable name', () => {
    const a = "identities/any(c:c/issuerAssignedId eq 'A@B.com' and c/issuer eq 'contoso.example')";
    const b = "identities/any(x:x/issuer eq 'contoso.example' and x/issuerAssignedId eq 'a@b.com')";
    expect(matches(a, subject({}, ids))).toBe(true);
    expect(matches(b, subject({}, ids))).toBe(true);
  });

  it('requires all clauses on the same identity', () => {
    const f = "identities/any(c:c/issuerAssignedId eq 'a@b.com' and c/issuer eq 'other.example')";
    expect(matches(f, subject({}, ids))).toBe(false);
  });

  it('allows issuerAssignedId alone and signInType', () => {
    expect(matches("identities/any(c:c/issuerAssignedId eq 'ann')", subject({}, ids))).toBe(true);
    expect(
      matches(
        "identities/any(c:c/signInType eq 'userName' and c/issuerAssignedId eq 'a@b.com')",
        subject({}, ids),
      ),
    ).toBe(false);
    expect(matches("identities/any(c:c/issuerAssignedId eq 'a@b.com')")).toBe(false);
  });

  it('combines with other terms', () => {
    const f = "identities/any(c:c/issuerAssignedId eq 'ann') and accountEnabled eq true";
    expect(matches(f, subject({}, ids))).toBe(true);
  });
});

describe('$filter parser: rejections', () => {
  it('classifies known but unsupported operators as unsupported, not syntax', () => {
    for (const op of ['ne', 'gt', 'ge', 'lt', 'le', 'in', 'has', 'NE']) {
      expect(errorKind(`mail ${op} 'a'`), op).toBe('unsupported');
    }
    expect(errorKind("jobTitle ne 'x'")).toBe('unsupported');
    expect(errorKind("mail in ('a','b')")).toBe('unsupported');
    expect(errorKind("identities/any(c:c/issuer ne 'a')")).toBe('unsupported');
    expect(errorKind("contains(mail,'a')")).toBe('unsupported');
    expect(errorKind("endswith(mail,'a')")).toBe('unsupported');
    expect(errorKind("mail eq 'a' and mail gt 'b'")).toBe('unsupported');
    // Genuinely malformed text stays a syntax error.
    expect(errorKind("mail foo 'a'")).toBe('syntax');
  });

  it('does not resolve prototype members as properties', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(errorKind(`${name} eq 'x'`), name).toBe('unsupported');
      expect(errorKind(`startswith(${name},'x')`), name).toBe('unsupported');
      expect(errorKind(`identities/any(c:c/${name} eq 'x')`), name).toBe('unsupported');
    }
  });

  it('rejects malformed text as syntax errors', () => {
    for (const f of [
      '',
      '   ',
      "mail eq 'unterminated",
      'mail eq',
      "mail eq 'a' and",
      "(mail eq 'a'",
      "mail eq 'a')",
      'mail eq 5',
      'accountEnabled eq 1',
      "startswith(mail 'a')",
      'startswith(mail,5)',
      "identities/any(c:d/issuer eq 'a')",
      "identities/any(c:c/issuer eq 'a'",
      "mail eq 'a' $",
    ]) {
      expect(errorKind(f), f).toBe('syntax');
    }
  });

  it('rejects unsupported properties, functions and extensions', () => {
    for (const f of [
      "jobTitle eq 'x'",
      "endswith(mail,'x')",
      "startswith(id,'x')",
      "not mail eq 'x'",
      "extension_00000000000000000000000000000000_Login eq 'x'",
      "extension_abcdef0123456789abcdef0123456789_Nope eq 'x'",
      "identities/any(c:c/foo eq 'x')",
    ]) {
      expect(errorKind(f), f).toBe('unsupported');
    }
  });
});
