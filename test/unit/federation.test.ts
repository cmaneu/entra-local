import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import { afterEach, describe, expect, it } from 'vitest';
import type { DirectoryFileError } from '../../src/config/directoryFile.js';
import { parseDirectory, type ResolvedIdentityProvider } from '../../src/config/directoryFile.js';
import { matchDomainHint } from '../../src/identity/federation/providers.js';
import {
  findOrCreateFederatedUser,
  profileFromInput,
  syntheticSub,
} from '../../src/identity/federation/jit.js';
import { buildTestApp, type TestApp } from '../helpers/buildTestApp.js';
import { TEST_TENANT_ID } from '../helpers/constants.js';

const SCHEMA = fileURLToPath(new URL('../../schemas/directory.v1.schema.json', import.meta.url));
const APP = 'cccccccc-1111-0000-0000-000000000002';

function doc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    apps: [
      {
        appId: APP,
        displayName: 'App',
        redirectUris: [{ uri: 'http://localhost:5173', type: 'spa' }],
      },
    ],
    identityProviders: [
      { id: 'google', type: 'google' },
      { id: 'apple', type: 'apple', displayName: 'Apple ID' },
      { id: 'facebook', type: 'facebook' },
      { id: 'c', type: 'oidc', issuer: 'https://idp.example' },
    ],
    userFlows: [{ displayName: 'f', applications: [APP], identityProviders: ['google', 'c'] }],
    ...extra,
  };
}

function issues(raw: unknown): string[] {
  try {
    parseDirectory(raw);
  } catch (err) {
    return (err as DirectoryFileError).issues.map((i) => `${i.path}: ${i.message}`);
  }
  return [];
}

describe('directory file - identityProviders', () => {
  it('resolves the idp claim value per provider type', () => {
    const d = parseDirectory(doc());
    expect(d.identityProviders.map((i) => [i.id, i.issuer, i.displayName])).toEqual([
      ['google', 'google.com', 'Google'],
      ['apple', 'appleid.apple.com', 'Apple ID'],
      ['facebook', 'facebook.com', 'Facebook'],
      ['c', 'https://idp.example', 'Custom OIDC'],
    ]);
    expect(d.userFlows[0]!.identityProviders).toEqual(['google', 'c']);
  });

  it('defaults to none, so a directory without providers is unchanged', () => {
    const d = parseDirectory({ version: 1 });
    expect(d.identityProviders).toEqual([]);
  });

  it('rejects an oidc provider without issuer, an issuer on a built-in, duplicates and unknown refs', () => {
    expect(issues(doc({ identityProviders: [{ id: 'c', type: 'oidc' }] }))[0]).toContain(
      'identityProviders[0].issuer',
    );
    expect(
      issues(doc({ identityProviders: [{ id: 'google', type: 'google', issuer: 'x' }] }))[0],
    ).toContain('may only be set for oidc');
    expect(
      issues(
        doc({
          identityProviders: [
            { id: 'a', type: 'google' },
            { id: 'A', type: 'facebook' },
          ],
          userFlows: [],
        }),
      ).join('\n'),
    ).toContain('duplicate identity provider id');
    expect(
      issues(doc({ userFlows: [{ displayName: 'f', identityProviders: ['nope'] }] }))[0],
    ).toContain("unknown identity provider 'nope'");
  });

  it('requires an issuer on a federated user identity', () => {
    const user = {
      id: 'aaaaaaaa-1111-0000-0000-000000000001',
      userPrincipalName: 'a@x.dev',
      displayName: 'A',
      identities: [{ signInType: 'federated', issuerAssignedId: 'sub-1' }],
    };
    expect(issues({ version: 1, users: [user] })[0]).toContain('federated identity');
    user.identities = [
      { signInType: 'federated', issuer: 'google.com', issuerAssignedId: 's' },
    ] as never;
    expect(issues({ version: 1, users: [user] })).toEqual([]);
  });

  it('agrees with the JSON Schema', () => {
    const unwrap = <T>(m: unknown): T => ((m as { default?: unknown }).default ?? m) as T;
    type Validate = ((d: unknown) => boolean) & { errors?: unknown };
    type AjvLike = { compile(schema: object): Validate };
    const Ajv = unwrap<new (o: object) => AjvLike>(AjvModule);
    const addFormats = unwrap<(a: AjvLike) => void>(addFormatsModule);
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(JSON.parse(readFileSync(SCHEMA, 'utf8')) as object);
    expect(validate(doc()), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(doc({ identityProviders: [{ id: 'x', type: 'github' }] }))).toBe(false);
  });
});

describe('domain hint matching', () => {
  const idps = parseDirectory(doc()).identityProviders;
  it('matches the idp claim value or the id, case-insensitively', () => {
    expect(matchDomainHint(idps, 'Google.com')?.id).toBe('google');
    expect(matchDomainHint(idps, 'apple')?.id).toBe('apple');
    expect(matchDomainHint(idps, 'https://idp.example')?.id).toBe('c');
  });
  it('ignores an unknown or empty hint', () => {
    expect(matchDomainHint(idps, 'organizations')).toBeUndefined();
    expect(matchDomainHint(idps, undefined)).toBeUndefined();
  });
});

describe('just-in-time provisioning', () => {
  let ctx: TestApp;
  afterEach(async () => {
    await ctx?.close();
  });
  const google: ResolvedIdentityProvider = {
    id: 'google',
    type: 'google',
    displayName: 'Google',
    issuer: 'google.com',
    profiles: [],
  };

  it('derives a stable subject from a typed email', () => {
    expect(syntheticSub('A@B.test')).toBe(syntheticSub(' a@b.test '));
    expect(profileFromInput('A@B.test', 'Ada King Lovelace')).toMatchObject({
      email: 'a@b.test',
      givenName: 'Ada',
      surname: 'King Lovelace',
    });
  });

  it('creates once, then finds the same user by its identity', async () => {
    ctx = await buildTestApp();
    const profile = profileFromInput('ada@gmail.test', 'Ada L');
    const first = findOrCreateFederatedUser(ctx.app.store, ctx.config, google, profile);
    const again = findOrCreateFederatedUser(ctx.app.store, ctx.config, google, profile);
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, user: { id: first.user.id } });
    expect(first.user.hasPassword).toBe(false);
  });

  it('does not link to a local account that owns the address', async () => {
    ctx = await buildTestApp();
    const local = ctx.app.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'dup@gmail.test',
      mail: 'dup@gmail.test',
      displayName: 'Local Dup',
    });
    const jit = findOrCreateFederatedUser(
      ctx.app.store,
      ctx.config,
      google,
      profileFromInput('dup@gmail.test', 'Fed Dup'),
    );
    expect(jit.created).toBe(true);
    expect(jit.user.id).not.toBe(local.id);
    expect(jit.user.userPrincipalName).not.toBe('dup@gmail.test');
  });

  it('derives a clean, collision-free UPN from a hash of issuer and subject', async () => {
    ctx = await buildTestApp();
    const oidc: ResolvedIdentityProvider = {
      ...google,
      id: 'contoso',
      type: 'oidc',
      issuer: 'https://idp.contoso.test/tenant',
    };
    ctx.app.store.users.create({
      tenantId: TEST_TENANT_ID,
      userPrincipalName: 'dup@gmail.test',
      mail: 'dup@gmail.test',
      displayName: 'Local Dup',
    });
    const jit = (sub: string) =>
      findOrCreateFederatedUser(ctx.app.store, ctx.config, oidc, {
        ...profileFromInput('dup@gmail.test', 'Fed'),
        sub,
      });
    // `a|b` and `a_b` used to sanitise to the same UPN.
    const a = jit('a|b');
    const b = jit('a_b');
    expect(a.user.id).not.toBe(b.user.id);
    for (const { user } of [a, b]) {
      expect(user.userPrincipalName).toMatch(/^sim-[0-9a-f]{12}@[^:/|]+$/);
    }
    expect(a.user.userPrincipalName).not.toBe(b.user.userPrincipalName);
    expect(jit('a|b').user.id).toBe(a.user.id);
  });
});
