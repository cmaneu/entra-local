import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/schema.js';
import { SEED } from '../../src/store/seed.js';
import { canWriteUsers, DELEGATED_WRITE_SCOPES } from '../../src/graph/auth.js';
import { GraphMessages } from '../../src/graph/errors.js';
import {
  parseExtensionProperties,
  parseUserCreate,
  parseUserPatch,
  type WriteResult,
} from '../../src/graph/userWrites.js';

describe('canWriteUsers (Q-A: app-only + scoped)', () => {
  it('allows an app-only token (no oid)', () => {
    expect(canWriteUsers({})).toBe(true);
    expect(canWriteUsers({ oid: '' })).toBe(true);
  });

  it('allows a delegated token carrying a write scope', () => {
    for (const scope of DELEGATED_WRITE_SCOPES) {
      expect(canWriteUsers({ oid: 'u1', scp: `openid ${scope}` })).toBe(true);
    }
  });

  it('L7: matches the scope names case-insensitively', () => {
    expect(canWriteUsers({ oid: 'u1', scp: 'user.readwrite.all' })).toBe(true);
    expect(canWriteUsers({ oid: 'u1', scp: 'DIRECTORY.ACCESSASUSER.ALL' })).toBe(true);
  });

  it('rejects a delegated token without a write scope', () => {
    expect(canWriteUsers({ oid: 'u1' })).toBe(false);
    expect(canWriteUsers({ oid: 'u1', scp: '' })).toBe(false);
    expect(canWriteUsers({ oid: 'u1', scp: 'User.Read openid profile' })).toBe(false);
    expect(canWriteUsers({ oid: 'u1', scp: 'User.ReadWrite' })).toBe(false);
  });
});

const directory = {
  extensionAppId: 'abcdef01-2345-6789-abcd-ef0123456789',
  customAttributes: [
    { name: 'Login', dataType: 'string' },
    { name: 'Flag', dataType: 'boolean' },
    { name: 'Count', dataType: 'int64' },
  ],
} as unknown as Config['directory'];
const config = { directory } as Pick<Config, 'directory'>;
const P = 'extension_abcdef0123456789abcdef0123456789_';

function failureOf<T>(result: WriteResult<T>): string {
  if (result.ok) throw new Error('expected a failure');
  return result.failure.message;
}

describe('parseExtensionProperties', () => {
  it('maps declared wire names to short names with strict types', () => {
    const r = parseExtensionProperties(config, {
      [`${P}Login`]: 'a',
      [`${P}flag`]: true,
      [`${P}Count`]: 12,
      displayName: 'ignored here',
    });
    expect(r).toEqual({ ok: true, value: { Login: 'a', Flag: true, Count: 12 } });
  });

  it('keeps null (clear) and rejects undeclared, foreign and mistyped values', () => {
    expect(parseExtensionProperties(config, { [`${P}Login`]: null })).toEqual({
      ok: true,
      value: { Login: null },
    });
    expect(failureOf(parseExtensionProperties(config, { [`${P}Nope`]: 'x' }))).toBe(
      GraphMessages.unknownProperty(`${P}Nope`),
    );
    const foreign = { extension_00000000000000000000000000000000_Login: 'x' };
    expect(parseExtensionProperties(config, foreign).ok).toBe(false);
    const mistyped = [
      ['Flag', 'true'],
      ['Login', 1],
      ['Count', '1'],
      ['Count', 1.5],
      ['Count', 2 ** 63],
    ] as const;
    for (const [name, value] of mistyped) {
      expect(failureOf(parseExtensionProperties(config, { [`${P}${name}`]: value }))).toBe(
        GraphMessages.invalidValue(`${P}${name}`),
      );
    }
  });

  it('rejects every extension when the directory declares none', () => {
    expect(parseExtensionProperties({ directory: undefined }, { [`${P}Login`]: 'a' }).ok).toBe(
      false,
    );
  });
});

describe('parseUserCreate', () => {
  const base = {
    displayName: 'Sam',
    identities: [
      {
        signInType: 'emailAddress',
        issuer: 'Contoso.Example',
        issuerAssignedId: ' Sam@Example.dev ',
      },
      { signInType: 'userName', issuer: 'Contoso.Example', issuerAssignedId: 'Sam' },
    ],
  };

  it('leaves the UPN unset (generated at creation), lower-cases the e-mail identity, keeps the issuer', () => {
    const r = parseUserCreate(config, base);
    if (!r.ok) throw new Error('unexpected failure');
    expect(r.value.userPrincipalName).toBeUndefined();
    expect(r.value.identities).toEqual([
      {
        signInType: 'emailAddress',
        issuer: 'Contoso.Example',
        issuerAssignedId: 'sam@example.dev',
      },
      { signInType: 'userName', issuer: 'Contoso.Example', issuerAssignedId: 'Sam' },
    ]);
    expect(r.value).toMatchObject({ accountEnabled: true, password: null, mail: null });
  });

  it('keeps a given UPN and requires a UPN or an identity', () => {
    const given = parseUserCreate(config, { ...base, userPrincipalName: 'Given@Example.dev' });
    expect(given.ok && given.value.userPrincipalName).toBe('Given@Example.dev');
    const onlyUpn = parseUserCreate(config, {
      displayName: 'S',
      userPrincipalName: 'a@example.dev',
    });
    expect(onlyUpn.ok).toBe(true);
    expect(failureOf(parseUserCreate(config, { displayName: 'S' }))).toBe(
      GraphMessages.requiredValue('userPrincipalName'),
    );
  });

  it('G3: userName and length rules', () => {
    const id = (signInType: string, issuer: string, issuerAssignedId: string) =>
      parseUserCreate(config, {
        displayName: 'S',
        identities: [{ signInType, issuer, issuerAssignedId }],
      });
    for (const bad of ['-a', '_a', 'a b', 'a.b', 'a'.repeat(65)]) {
      expect(id('userName', 'x', bad).ok, bad).toBe(false);
    }
    for (const good of ['a', '9z', 'a-b_c', 'a'.repeat(64)])
      expect(id('userName', 'x', good).ok, good).toBe(true);
    expect(id('userName', 'i'.repeat(512), 'a').ok).toBe(true);
    expect(id('userName', 'i'.repeat(513), 'a').ok).toBe(false);
    expect(id('emailAddress', 'x', `${'e'.repeat(60)}@example.dev`).ok).toBe(false);
  });

  it('turns an empty mail into null and drops null extensions', () => {
    const r = parseUserCreate(config, {
      ...base,
      mail: '',
      [`${P}Login`]: null,
      [`${P}Flag`]: false,
    });
    expect(r.ok && r.value.mail).toBeNull();
    expect(r.ok && r.value.customAttributes).toEqual({ Flag: false });
  });

  it('checks the password policy with the exact message', () => {
    const short = parseUserCreate(config, { ...base, passwordProfile: { password: 'abc' } });
    expect(failureOf(short)).toBe(GraphMessages.passwordComplexity);
    const ok = parseUserCreate(config, { ...base, passwordProfile: { password: 'long-enough-1' } });
    expect(ok.ok && ok.value.password).toBe('long-enough-1');
    expect(parseUserCreate(config, { ...base, passwordProfile: {} }).ok).toBe(false);
  });

  it('G4: a too-weak or too-long password gets the complexity message; 256 characters pass', () => {
    const weak = parseUserCreate(config, {
      ...base,
      passwordProfile: { password: 'a'.repeat(8) },
    });
    expect(failureOf(weak)).toBe(GraphMessages.passwordComplexity);
    const long = parseUserCreate(config, {
      ...base,
      passwordProfile: { password: SEED.userPassword.padEnd(257, 'a') },
    });
    expect(failureOf(long)).toBe(GraphMessages.passwordComplexity);
    const max = SEED.userPassword.padEnd(256, 'a');
    const ok = parseUserCreate(config, { ...base, passwordProfile: { password: max } });
    expect(ok.ok && ok.value.password).toBe(max);
  });

  it('rejects non-objects and a wrong @odata.type, accepts the type in any case', () => {
    for (const body of [null, 'x', 5, []]) {
      expect(failureOf(parseUserCreate(config, body))).toBe(GraphMessages.emptyPayload);
    }
    const group = { ...base, '@odata.type': '#microsoft.graph.group' };
    expect(parseUserCreate(config, group).ok).toBe(false);
    expect(parseUserCreate(config, { ...base, '@odata.type': 'Microsoft.Graph.User' }).ok).toBe(
      true,
    );
    expect(parseUserCreate(config, { ...base, '@odata.type': '#microsoft.graph.user' }).ok).toBe(
      true,
    );
  });
});

describe('parseUserPatch', () => {
  it('returns only the supplied fields', () => {
    const r = parseUserPatch(config, {
      accountEnabled: false,
      displayName: 'N',
      mail: 'new@example.dev',
      givenName: null,
      jobTitle: 'ignored',
      [`${P}Login`]: null,
      [`${P}Count`]: 3,
    });
    expect(r).toEqual({
      ok: true,
      value: {
        accountEnabled: false,
        displayName: 'N',
        mail: 'new@example.dev',
        givenName: null,
        extensions: { Login: null, Count: 3 },
      },
    });
    expect(parseUserPatch(config, {})).toEqual({ ok: true, value: { extensions: {} } });
  });

  it('G5: rejects clearing mail', () => {
    expect(failureOf(parseUserPatch(config, { mail: null }))).toBe(GraphMessages.mailCannotBeNull);
    expect(failureOf(parseUserPatch(config, { mail: '' }))).toBe(GraphMessages.mailCannotBeNull);
  });

  it('L3: a passwordProfile without a password leaves the password alone', () => {
    const r = parseUserPatch(config, { passwordProfile: { forceChangePasswordNextSignIn: true } });
    expect(r).toEqual({ ok: true, value: { extensions: {} } });
    expect(parseUserPatch(config, { passwordProfile: {} }).ok).toBe(true);
    // A wrongly typed flag is still invalid, and POST still requires the password.
    expect(
      parseUserPatch(config, { passwordProfile: { forceChangePasswordNextSignIn: 'x' } }).ok,
    ).toBe(false);
  });

  it('rejects wrong types, a cleared displayName and non-objects', () => {
    expect(parseUserPatch(config, { accountEnabled: 'no' }).ok).toBe(false);
    expect(parseUserPatch(config, { displayName: null }).ok).toBe(false);
    expect(parseUserPatch(config, { surname: 5 }).ok).toBe(false);
    expect(failureOf(parseUserPatch(config, [1]))).toBe(GraphMessages.emptyPayload);
    expect(failureOf(parseUserPatch(config, { passwordProfile: { password: 'x' } }))).toBe(
      GraphMessages.passwordComplexity,
    );
  });

  it('G4: a too-weak or too-long password gets the complexity message', () => {
    expect(
      failureOf(parseUserPatch(config, { passwordProfile: { password: 'a'.repeat(8) } })),
    ).toBe(GraphMessages.passwordComplexity);
    expect(
      failureOf(
        parseUserPatch(config, {
          passwordProfile: { password: SEED.userPassword.padEnd(257, 'a') },
        }),
      ),
    ).toBe(GraphMessages.passwordComplexity);
    expect(
      parseUserPatch(config, { passwordProfile: { password: SEED.userPassword.padEnd(256, 'a') } })
        .ok,
    ).toBe(true);
  });
});
