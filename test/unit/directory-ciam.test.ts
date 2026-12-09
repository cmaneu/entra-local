import { describe, expect, it } from 'vitest';
import { DirectoryFileError, parseDirectory } from '../../src/config/directoryFile.js';
import { hashPassword } from '../../src/store/hashing.js';
import {
  DEFAULT_USER_FLOW,
  attributeWireName,
  createUserFromFlow,
  emailTaken,
  extensionName,
  flowForApp,
  isValidEmail,
  signUpFlowFor,
  parseExtensionName,
  InvalidEmailError,
  UserAlreadyExistsError,
  UserFlowAttributesError,
  validateAttributes,
} from '../../src/identity/userFlows.js';
import { buildTestStore, type TestStore } from '../helpers/buildTestStore.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

/** Unit tests for the CIAM directory additions (spec 2026-12-05_40-external-id-ciam-directory): file schema, flows, repositories. */

const U1 = 'aaaaaaaa-1111-0000-0000-000000000001';
const U2 = 'aaaaaaaa-1111-0000-0000-000000000002';
const A1 = 'cccccccc-1111-0000-0000-000000000001';
const A2 = 'cccccccc-1111-0000-0000-000000000002';
const EXT = 'dddddddd-1111-0000-0000-000000000001';

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function doc(over: Doc = {}): Doc {
  return {
    version: 1,
    tenant: { domain: 'x.onmicrosoft.com' },
    extensionAppId: EXT,
    customAttributes: [
      { name: 'Company', dataType: 'string' },
      { name: 'Points', dataType: 'int64' },
      { name: 'Terms', dataType: 'boolean' },
    ],
    users: [{ id: U1, userPrincipalName: 'a@x.dev', displayName: 'A' }],
    apps: [
      { appId: A1, displayName: 'One' },
      { appId: A2, displayName: 'Two' },
    ],
    userFlows: [
      {
        id: 'f1',
        displayName: 'Flow',
        applications: [A1],
        attributes: ['givenName', 'Company', 'Points', 'Terms'],
      },
    ],
    ...over,
  };
}

function issues(raw: unknown): { path: string; message: string }[] {
  try {
    parseDirectory(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(DirectoryFileError);
    return (err as DirectoryFileError).issues;
  }
  throw new Error('expected parseDirectory to throw');
}

describe('directory file - CIAM fields', () => {
  it('parses and normalizes domain, attributes, flows and user identities', () => {
    const d = parseDirectory(
      doc({
        extensionAppId: EXT.toUpperCase(),
        users: [
          {
            id: U1,
            userPrincipalName: 'a@x.dev',
            displayName: 'A',
            identities: [{ signInType: 'userName', issuerAssignedId: 'a' }],
            customAttributes: { Company: 'Acme', Points: 7, Terms: true },
          },
        ],
        userFlows: [
          { displayName: 'Flow', applications: [A1.toUpperCase()], attributes: ['givenname'] },
        ],
      }),
    );
    expect(d.tenant.domain).toBe('x.onmicrosoft.com');
    expect(d.extensionAppId).toBe(EXT);
    expect(d.users[0]!.identities).toEqual([
      { signInType: 'userName', issuer: null, issuerAssignedId: 'a' },
    ]);
    expect(d.users[0]!.customAttributes).toEqual({ Company: 'Acme', Points: 7, Terms: true });
    expect(d.userFlows[0]).toEqual({
      id: 'Flow',
      displayName: 'Flow',
      applications: [A1],
      attributes: [{ name: 'givenName', dataType: 'string', custom: false }],
      signInMethod: 'emailPassword',
      identityProviders: [],
    });
  });

  it('requires extensionAppId when customAttributes are declared', () => {
    const d = doc();
    delete d.extensionAppId;
    expect(issues(d).map((i) => i.path)).toContain('extensionAppId');
    // ... but not when none are declared.
    expect(() => parseDirectory({ version: 1, tenant: { domain: 'x.dev' } })).not.toThrow();
  });

  it('rejects a bad extensionAppId and unknown dataType', () => {
    expect(issues(doc({ extensionAppId: 'nope' })).length).toBeGreaterThan(0);
    expect(
      issues(doc({ customAttributes: [{ name: 'X', dataType: 'float' }] })).length,
    ).toBeGreaterThan(0);
  });

  it('rejects duplicate and built-in custom attribute names', () => {
    const dup = doc({
      customAttributes: [
        { name: 'Company', dataType: 'string' },
        { name: 'company', dataType: 'string' },
        { name: 'surname', dataType: 'string' },
      ],
      userFlows: [],
    });
    expect(issues(dup).map((i) => i.path)).toEqual([
      'customAttributes[1].name',
      'customAttributes[2].name',
    ]);
  });

  it('reports type errors in user custom attributes', () => {
    const d = doc();
    d.users[0].customAttributes = { Company: 5, Points: 1.5, Terms: 'yes', Unknown: 'x' };
    expect(issues(d).map((i) => i.path)).toEqual([
      'users[0].customAttributes.Company',
      'users[0].customAttributes.Points',
      'users[0].customAttributes.Terms',
      'users[0].customAttributes.Unknown',
    ]);
    const big = doc();
    big.users[0].customAttributes = { Points: 2 ** 63 };
    expect(issues(big)).toHaveLength(1);
    const edge = doc();
    edge.users[0].customAttributes = { Points: -(2 ** 63) };
    expect(() => parseDirectory(edge)).not.toThrow();
  });

  it('rejects an app in two user flows', () => {
    const d = doc();
    d.userFlows.push({ id: 'f2', displayName: 'Other', applications: [A2, A1], attributes: [] });
    const found = issues(d);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: 'userFlows[1].applications[1]' });
    expect(found[0]!.message).toContain('at most one flow');
  });

  it('rejects unknown flow apps, unknown/duplicate attributes and duplicate flow ids', () => {
    const d = doc();
    d.userFlows = [
      {
        id: 'f',
        displayName: 'a',
        applications: ['cccccccc-9999-0000-0000-000000000009'],
        attributes: ['nope', 'givenName', 'GivenName'],
      },
      { id: 'F', displayName: 'b', applications: [], attributes: [] },
    ];
    expect(issues(d).map((i) => i.path)).toEqual([
      'userFlows[0].applications[0]',
      'userFlows[0].attributes[0]',
      'userFlows[0].attributes[2]',
      'userFlows[1].id',
    ]);
  });

  it('rejects duplicate identities across users (case-insensitive)', () => {
    const d = doc();
    d.users.push({ id: U2, userPrincipalName: 'b@x.dev', displayName: 'B' });
    d.users[0].identities = [{ signInType: 'userName', issuerAssignedId: 'Ann' }];
    d.users[1].identities = [{ signInType: 'userName', issuerAssignedId: 'ann' }];
    expect(issues(d).map((i) => i.path)).toEqual(['users[1].identities[0]']);
  });

  it('rejects an identity that duplicates another one through the default issuer', () => {
    const twoUsers = (tenant: Doc, first: Doc, second: Doc): Doc => {
      const d = doc({ tenant });
      d.users.push({ id: U2, userPrincipalName: 'b@x.dev', displayName: 'B' });
      d.users[0].identities = [{ signInType: 'userName', ...first }];
      d.users[1].identities = [{ signInType: 'userName', ...second }];
      return d;
    };
    // Default issuer (tenant.domain) versus the same domain written out, in another case.
    expect(
      issues(
        twoUsers(
          { domain: 'x.onmicrosoft.com' },
          { issuerAssignedId: 'ada' },
          { issuer: 'X.OnMicrosoft.com', issuerAssignedId: 'ADA' },
        ),
      ).map((i) => i.path),
    ).toEqual(['users[1].identities[0]']);
    // No domain, but a tenant id: the default is <tenant id>.onmicrosoft.com.
    expect(
      issues(
        twoUsers(
          { id: '11111111-1111-1111-1111-111111111111' },
          { issuerAssignedId: 'ada' },
          {
            issuer: '11111111-1111-1111-1111-111111111111.onmicrosoft.com',
            issuerAssignedId: 'ada',
          },
        ),
      ).map((i) => i.path),
    ).toEqual(['users[1].identities[0]']);
    // Different explicit issuers stay distinct.
    expect(() =>
      parseDirectory(
        twoUsers(
          { domain: 'x.dev' },
          { issuer: 'a.dev', issuerAssignedId: 'ada' },
          { issuer: 'b.dev', issuerAssignedId: 'ada' },
        ),
      ),
    ).not.toThrow();
  });

  it("rejects an identity equal to another user's UPN, but allows the user's own", () => {
    const d = doc();
    d.users.push({ id: U2, userPrincipalName: 'b@x.dev', displayName: 'B' });
    d.users[0].identities = [
      { signInType: 'emailAddress', issuerAssignedId: 'A@X.dev' }, // own UPN: fine
      { signInType: 'userName', issuerAssignedId: 'B@x.DEV' }, // another user's UPN
    ];
    expect(issues(d).map((i) => i.path)).toEqual(['users[0].identities[1].issuerAssignedId']);
  });

  it('rejects unknown keys and a bad signInType in identities', () => {
    const d = doc();
    d.users[0].identities = [{ signInType: 'bogus', issuerAssignedId: 'a' }];
    expect(issues(d).length).toBeGreaterThan(0);
    const e = doc();
    e.users[0].identities = [{ signInType: 'userName', issuerAssignedId: 'a', nope: 1 }];
    expect(issues(e).length).toBeGreaterThan(0);
  });
});

describe('userFlows helpers', () => {
  const config = { tenantId: TEST_TENANT_ID, directory: parseDirectory(doc()) };
  const flow = config.directory.userFlows[0]!;

  it('flowForApp finds the app flow case-insensitively and returns undefined otherwise', () => {
    expect(flowForApp(config, A1.toUpperCase())?.id).toBe('f1');
    expect(flowForApp(config, A2)).toBeUndefined();
    expect(flowForApp({}, A1)).toBeUndefined();
  });

  it('extensionName and parseExtensionName round-trip', () => {
    const wire = extensionName(config, 'Company');
    expect(wire).toBe('extension_dddddddd111100000000000000000001_Company');
    expect(parseExtensionName(config, wire!)).toBe('Company');
    // Matched case-insensitively; the declared spelling is returned.
    expect(parseExtensionName(config, 'EXTENSION_DDDDDDDD111100000000000000000001_company')).toBe(
      'Company',
    );
    // Undeclared attributes and foreign prefixes are not recognised.
    expect(
      parseExtensionName(config, 'extension_dddddddd111100000000000000000001_Nope'),
    ).toBeUndefined();
    expect(parseExtensionName(config, 'extension_other_Company')).toBeUndefined();
    expect(
      parseExtensionName(config, 'extension_dddddddd111100000000000000000001_'),
    ).toBeUndefined();
    expect(extensionName({}, 'Company')).toBeUndefined();
  });

  it('signUpFlowFor falls back to the frozen default flow', () => {
    expect(signUpFlowFor(config, A1).id).toBe('f1');
    expect(signUpFlowFor(config, A2)).toBe(DEFAULT_USER_FLOW);
    expect(signUpFlowFor({}, A1)).toBe(DEFAULT_USER_FLOW);
    expect(DEFAULT_USER_FLOW).toMatchObject({
      id: 'default',
      displayName: 'Default sign-up',
      applications: [],
      attributes: [
        { name: 'givenName', dataType: 'string', custom: false },
        { name: 'surname', dataType: 'string', custom: false },
      ],
    });
    expect(Object.isFrozen(DEFAULT_USER_FLOW)).toBe(true);
  });

  it('attributeWireName prefixes custom attributes only', () => {
    expect(attributeWireName(config, { name: 'givenName', custom: false })).toBe('givenName');
    expect(attributeWireName(config, { name: 'Company', custom: true })).toBe(
      'extension_dddddddd111100000000000000000001_Company',
    );
    expect(attributeWireName({}, { name: 'Company', custom: true })).toBe('Company');
  });

  it('isValidEmail needs a dotted domain', () => {
    expect(isValidEmail('a@b.dev')).toBe(true);
    expect(isValidEmail('a@b')).toBe(false);
    expect(isValidEmail('a b@c.dev')).toBe(false);
    expect(isValidEmail('')).toBe(false);
  });

  it('emailTaken sees UPNs, mail and sign-in identities', () => {
    const ctx = buildTestStore();
    ctx.store.seed();
    try {
      expect(emailTaken(ctx.store, 'nobody@example.dev')).toBe(false);
      const user = ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'upn@example.dev',
        mail: 'Mail@Example.Dev',
        displayName: 'U',
      });
      ctx.store.users.replaceIdentities(user.id, [
        {
          signInType: 'emailAddress',
          issuer: 'x.onmicrosoft.com',
          issuerAssignedId: 'id@example.dev',
        },
      ]);
      expect(emailTaken(ctx.store, 'UPN@example.dev')).toBe(true);
      expect(emailTaken(ctx.store, 'mail@example.dev')).toBe(true);
      expect(emailTaken(ctx.store, 'ID@example.dev')).toBe(true);
    } finally {
      ctx.close();
    }
  });

  it('validateAttributes checks types, ranges, required booleans and unknown keys', () => {
    const ok = { givenName: 'A', Company: 'c', Points: 3, Terms: true };
    expect(validateAttributes(flow, ok)).toEqual({ invalid: [], missing: [] });
    expect(validateAttributes(flow, {})).toEqual({
      invalid: [],
      missing: ['givenName', 'Company', 'Points', 'Terms'],
    });
    expect(validateAttributes(flow, { ...ok, Terms: false }).missing).toEqual(['Terms']);
    expect(validateAttributes(flow, { ...ok, Points: '3' }).invalid).toEqual(['Points']);
    expect(validateAttributes(flow, { ...ok, Points: 1.5 }).invalid).toEqual(['Points']);
    expect(validateAttributes(flow, { ...ok, Points: 2 ** 63 }).invalid).toEqual(['Points']);
    expect(validateAttributes(flow, { ...ok, Company: 4 }).invalid).toEqual(['Company']);
    expect(validateAttributes(flow, { ...ok, Terms: 'true' }).invalid).toEqual(['Terms']);
    expect(validateAttributes(flow, { ...ok, extra: 1 }).invalid).toEqual(['extra']);
    expect(validateAttributes(flow, { ...ok, givenName: '' }).missing).toEqual(['givenName']);
  });
});

describe('createUserFromFlow', () => {
  let ctx: TestStore;
  const config = { tenantId: TEST_TENANT_ID, directory: parseDirectory(doc()) };
  const flow = config.directory.userFlows[0]!;
  const attrs = { givenName: 'Ann', Company: 'Acme', Points: 9, Terms: true };

  const open = (): void => {
    ctx = buildTestStore();
    ctx.store.seed();
  };

  it('creates the user with attributes and an emailAddress identity (issuer = tenant domain)', () => {
    open();
    try {
      const user = createUserFromFlow(ctx.store, config, flow, {
        email: ' Ann@Example.Dev ',
        attributes: attrs,
        password: 'Password1!',
      });
      expect(user).toMatchObject({
        userPrincipalName: 'ann@example.dev',
        mail: 'ann@example.dev',
        givenName: 'Ann',
        displayName: 'Ann',
        hasPassword: true,
        customAttributes: { Company: 'Acme', Points: 9, Terms: true },
      });
      expect(ctx.store.users.listIdentities(user.id)).toEqual([
        {
          signInType: 'emailAddress',
          issuer: 'x.onmicrosoft.com',
          issuerAssignedId: 'ann@example.dev',
        },
      ]);
      expect(ctx.store.users.findBySignInName('ANN@example.dev')?.id).toBe(user.id);
    } finally {
      ctx.close();
    }
  });

  it('stores a pre-computed passwordHash (wins over password)', () => {
    open();
    try {
      const hash = hashPassword('Sup3r-secret');
      const user = createUserFromFlow(ctx.store, config, flow, {
        email: 'hash@example.dev',
        attributes: attrs,
        password: 'plaintext-ignored',
        passwordHash: hash,
      });
      expect(user.hasPassword).toBe(true);
      expect(ctx.store.users.verifyPassword(user.id, 'Sup3r-secret')).toBe(true);
      expect(ctx.store.users.verifyPassword(user.id, 'plaintext-ignored')).toBe(false);
    } finally {
      ctx.close();
    }
  });

  it('falls back to <tenantId>.onmicrosoft.com without tenant.domain', () => {
    open();
    try {
      const noDomain = parseDirectory(doc({ tenant: {} }));
      const user = createUserFromFlow(
        ctx.store,
        { tenantId: TEST_TENANT_ID, directory: noDomain },
        noDomain.userFlows[0]!,
        { email: 'z@example.dev', attributes: attrs },
      );
      expect(ctx.store.users.listIdentities(user.id)[0]!.issuer).toBe(
        `${TEST_TENANT_ID}.onmicrosoft.com`,
      );
    } finally {
      ctx.close();
    }
  });

  it('finds existing users by UPN or mail in any case and rejects bad addresses', () => {
    open();
    try {
      ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'Ann@Example.dev',
        displayName: 'Mixed',
      });
      ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'someone-else@example.dev',
        mail: 'Contact@Example.Dev',
        displayName: 'Mail only',
      });
      const before = ctx.store.users.count();
      for (const email of ['ann@example.dev', 'ANN@EXAMPLE.DEV', 'contact@example.dev']) {
        expect(() =>
          createUserFromFlow(ctx.store, config, flow, { email, attributes: attrs }),
        ).toThrow(UserAlreadyExistsError);
      }
      expect(ctx.store.users.count()).toBe(before);
      for (const email of ['', '   ', 'no-at-sign', 'a@b', 'a b@c.dev']) {
        expect(() =>
          createUserFromFlow(ctx.store, config, flow, { email, attributes: attrs }),
        ).toThrow(InvalidEmailError);
      }
    } finally {
      ctx.close();
    }
  });

  it('maps a UNIQUE violation that gets past the precheck (SQLITE_CONSTRAINT_UNIQUE)', () => {
    open();
    try {
      ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'race@example.dev',
        displayName: 'Existing',
      });
      const before = ctx.store.users.count();
      // Simulate a concurrent sign-up: the precheck sees nothing, the insert hits the constraint.
      const blind = {
        ...ctx.store,
        users: {
          ...ctx.store.users,
          findByEmail: () => undefined,
          findBySignInName: () => undefined,
        },
      };
      let caught: unknown;
      try {
        createUserFromFlow(blind, config, flow, { email: 'race@example.dev', attributes: attrs });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(UserAlreadyExistsError);
      expect(ctx.store.users.count()).toBe(before);
    } finally {
      ctx.close();
    }
  });

  it('throws typed errors for bad attributes and an existing user (no partial rows)', () => {
    open();
    try {
      expect(() =>
        createUserFromFlow(ctx.store, config, flow, {
          email: 'a@e.dev',
          attributes: { ...attrs, Terms: false },
        }),
      ).toThrow(UserFlowAttributesError);
      createUserFromFlow(ctx.store, config, flow, { email: 'a@e.dev', attributes: attrs });
      expect(() =>
        createUserFromFlow(ctx.store, config, flow, { email: 'A@E.dev', attributes: attrs }),
      ).toThrow(UserAlreadyExistsError);
      // An identity held by another user (not the UPN) is mapped from the UNIQUE violation.
      const other = ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'someone@e.dev',
        displayName: 'S',
      });
      ctx.store.users.replaceIdentities(other.id, [
        { signInType: 'emailAddress', issuer: 'x.onmicrosoft.com', issuerAssignedId: 'b@e.dev' },
      ]);
      // The precheck already sees it via findBySignInName; force the UNIQUE path on the UPN too.
      const before = ctx.store.users.count();
      expect(() =>
        createUserFromFlow(ctx.store, config, flow, { email: 'b@e.dev', attributes: attrs }),
      ).toThrow(UserAlreadyExistsError);
      expect(ctx.store.users.count()).toBe(before);
    } finally {
      ctx.close();
    }
  });
});

describe('users repository: identities, attributes, deletion', () => {
  let ctx: TestStore;
  const mk = (upn: string) =>
    ctx.store.users.create({ tenantId: TEST_TENANT_ID, userPrincipalName: upn, displayName: upn });

  const setup = (): void => {
    ctx = buildTestStore();
    ctx.store.seed();
  };

  it('stores identities with case-insensitive uniqueness per issuer', () => {
    setup();
    try {
      const a = mk('a@e.dev');
      const b = mk('b@e.dev');
      const id = (assigned: string, issuer = 'Contoso.com') => ({
        signInType: 'userName' as const,
        issuer,
        issuerAssignedId: assigned,
      });
      ctx.store.users.replaceIdentities(a.id, [id('Alice')]);
      expect(ctx.store.users.listIdentities(a.id)).toEqual([id('Alice')]);
      expect(() => ctx.store.users.replaceIdentities(b.id, [id('ALICE', 'contoso.COM')])).toThrow(
        /UNIQUE/,
      );
      // The failed replace changed nothing.
      expect(ctx.store.users.listIdentities(b.id)).toEqual([]);
      // Same name under another issuer is fine.
      ctx.store.users.replaceIdentities(b.id, [id('alice', 'other.com')]);
      expect(ctx.store.users.findByIdentity('CONTOSO.com', 'aLICE')?.id).toBe(a.id);
      // Replace is exact, and idempotent for the same user.
      ctx.store.users.replaceIdentities(a.id, [id('alice')]);
      expect(ctx.store.users.listIdentities(a.id)).toEqual([id('alice')]);
      ctx.store.users.replaceIdentities(a.id, []);
      expect(ctx.store.users.listIdentities(a.id)).toEqual([]);
    } finally {
      ctx.close();
    }
  });

  it('rejects an unknown sign-in type and cascades identities with the user', () => {
    setup();
    try {
      const a = mk('a@e.dev');
      expect(() =>
        ctx.store.users.replaceIdentities(a.id, [
          { signInType: 'bogus' as never, issuer: 'i', issuerAssignedId: 'x' },
        ]),
      ).toThrow(/Unsupported sign-in type/);
      ctx.store.users.replaceIdentities(a.id, [
        { signInType: 'emailAddress', issuer: 'i', issuerAssignedId: 'x' },
      ]);
      expect(ctx.store.deleteUserCascade(a.id)).toBe(true);
      expect(ctx.store.users.findByIdentity('i', 'x')).toBeUndefined();
      expect(ctx.store.users.listIdentities(a.id)).toEqual([]);
    } finally {
      ctx.close();
    }
  });

  it('findBySignInName prefers the exact UPN over an identity, then matches identities', () => {
    setup();
    try {
      const upnUser = mk('bob');
      const idUser = mk('carol@e.dev');
      ctx.store.users.replaceIdentities(idUser.id, [
        { signInType: 'userName', issuer: 'i', issuerAssignedId: 'bob' },
        { signInType: 'emailAddress', issuer: 'i', issuerAssignedId: 'Carol.Alt@e.dev' },
      ]);
      expect(ctx.store.users.findBySignInName('bob')?.id).toBe(upnUser.id);
      expect(ctx.store.users.findBySignInName('carol.alt@E.DEV')?.id).toBe(idUser.id);
      expect(ctx.store.users.findBySignInName('nobody')).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  it('resolves the UPN case-insensitively, preferring an exact-case match, before identities', () => {
    setup();
    try {
      const lower = mk('bob@x.com');
      expect(ctx.store.users.findBySignInName('BOB@X.com')?.id).toBe(lower.id);
      const upper = mk('BOB@x.COM2'); // different UPN: must not interfere
      expect(ctx.store.users.findBySignInName('bob@x.com2')?.id).toBe(upper.id);
      // Two UPNs that differ only in case (allowed by the case-sensitive UNIQUE): each exact
      // spelling resolves to its own user, any other case to the oldest one.
      const older = ctx.store.users.create({
        id: '00000000-0000-0000-0000-00000000000a',
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'bob@x.dev',
        displayName: 'older',
      });
      const newer = ctx.store.users.create({
        id: '00000000-0000-0000-0000-00000000000b',
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'Bob@x.dev',
        displayName: 'newer',
      });
      expect(ctx.store.users.findBySignInName('bob@x.dev')?.id).toBe(older.id);
      expect(ctx.store.users.findBySignInName('Bob@x.dev')?.id).toBe(newer.id);
      expect(ctx.store.users.findBySignInName('BOB@x.dev')?.id).toBe(older.id);
      // An identity never beats a UPN match, in any case.
      const idUser = mk('carol@x.com');
      ctx.store.users.replaceIdentities(idUser.id, [
        { signInType: 'userName', issuer: 'i', issuerAssignedId: 'bob@x.com' },
      ]);
      expect(ctx.store.users.findBySignInName('Bob@X.com')?.id).toBe(lower.id);
      // findByEmail covers mail as well.
      const m = ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'dave',
        mail: 'Dave@X.com',
        displayName: 'D',
      });
      expect(ctx.store.users.findByEmail('dave@x.COM')?.id).toBe(m.id);
      expect(ctx.store.users.findByEmail('nobody@x.com')).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  it('round-trips custom attributes and clears them with an empty object', () => {
    setup();
    try {
      const u = ctx.store.users.create({
        tenantId: TEST_TENANT_ID,
        userPrincipalName: 'x@e.dev',
        displayName: 'X',
        customAttributes: { Company: 'Acme', Points: 3, Terms: false },
      });
      expect(u.customAttributes).toEqual({ Company: 'Acme', Points: 3, Terms: false });
      expect(ctx.store.users.update(u.id, { displayName: 'Y' })!.customAttributes).toEqual(
        u.customAttributes,
      );
      expect(ctx.store.users.update(u.id, { customAttributes: {} })!.customAttributes).toEqual({});
      expect(mk('plain@e.dev').customAttributes).toEqual({});
    } finally {
      ctx.close();
    }
  });

  it('deleteUserCascade removes grants that reference the user and reports a missing user', () => {
    setup();
    try {
      const u = mk('g@e.dev');
      const appId = ctx.store.apps.list()[0]!.appId;
      ctx.store.refreshTokens.insert({
        token: 'plain-token',
        appId,
        userId: u.id,
        scopes: 'openid',
        expiresAt: ctx.now + 1000,
      });
      expect(() => ctx.store.users.delete(u.id)).toThrow(/FOREIGN KEY/);
      expect(ctx.store.deleteUserCascade(u.id)).toBe(true);
      expect(ctx.store.users.getById(u.id)).toBeUndefined();
      expect(ctx.store.deleteUserCascade(u.id)).toBe(false);
    } finally {
      ctx.close();
    }
  });

  it('deletedItems records, refreshes, lists and removes', () => {
    setup();
    try {
      const { deletedItems } = ctx.store;
      expect(deletedItems.record('id-1', 'user')).toEqual({
        id: 'id-1',
        kind: 'user',
        deletedAt: ctx.now,
      });
      deletedItems.record('id-2', 'group');
      deletedItems.record('id-1', 'user');
      expect(deletedItems.list().map((d) => d.id)).toEqual(['id-1', 'id-2']);
      expect(deletedItems.list('group').map((d) => d.id)).toEqual(['id-2']);
      expect(deletedItems.remove('id-1')).toBe(true);
      expect(deletedItems.remove('id-1')).toBe(false);
      expect(deletedItems.get('id-1')).toBeUndefined();
    } finally {
      ctx.close();
    }
  });
});
