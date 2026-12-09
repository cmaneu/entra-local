import type { LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/schema.js';
import { GraphMessages } from '../../src/graph/errors.js';
import {
  EXT_AGE,
  EXT_LOGIN,
  EXT_TERMS,
  EXT_VISITS,
  SEED_USER_ID,
  SEED_USER_PASSWORD,
  SEED_USER_UPN,
  SPA_APP_ID,
  T,
  appOnlyToken,
  bootWritesApp,
  delegatedToken,
  graphCall,
  passwordSignIn,
  redeemRefresh,
  userBody,
  type WritesApp,
} from '../helpers/graphWrites.js';

/**
 * Integration tests for Graph user writes (`GRAPH_WRITES`): authorization, create/patch/delete,
 * deleted items, revokeSignInSessions, the compat `/v1.0` alias and the error body shape.
 */

const USERS = '/graph/v1.0/users';
const CONFLICT_PREFIX = 'Another object with the same value for property';

interface GraphError {
  error: {
    code: string;
    message: string;
    innerError: { date: string; 'request-id': string; 'client-request-id': string };
  };
}

let ctx: WritesApp;
let writer: string;

beforeEach(async () => {
  ctx = await bootWritesApp();
  writer = await appOnlyToken(ctx.app);
});

afterEach(async () => {
  await ctx?.close();
});

const call = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
  token: string | null = writer,
  headers: Record<string, string> = {},
) => graphCall(ctx.app, method, url, token ?? undefined, body, headers);

async function create(login: string, overrides: Record<string, unknown> = {}) {
  const res = await call('POST', USERS, userBody(login, overrides));
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; userPrincipalName: string };
}

describe('flag off', () => {
  it('registers no write routes and no compat alias', async () => {
    await ctx.close();
    ctx = await bootWritesApp({ graphWrites: false });
    const token = await appOnlyToken(ctx.app);

    const post = await graphCall(ctx.app, 'POST', USERS, token, userBody('off'));
    expect(post.statusCode).toBe(404);
    expect((post.json() as { error: { code: string } }).error.code).toBe('not_found');

    const del = await graphCall(ctx.app, 'DELETE', `${USERS}/${SEED_USER_ID}`, token);
    expect(del.statusCode).toBe(404);
    expect(ctx.app.store.users.getById(SEED_USER_ID)).toBeDefined();

    // /v1.0 is not Graph on the compat host: it stays the SPA fallback / a plain 404.
    const alias = await graphCall(ctx.app, 'GET', '/v1.0/users', token);
    expect(String(alias.headers['content-type'])).not.toContain('application/json');
  });
});

describe('authorization (app-only + scoped)', () => {
  it('401 without a token and with a non-Graph audience', async () => {
    const none = await call('POST', USERS, userBody('anon'), null);
    expect(none.statusCode).toBe(401);
    expect(none.headers['www-authenticate']).toContain('invalid_token');
    expect((none.json() as GraphError).error.code).toBe('InvalidAuthenticationToken');

    const other = await delegatedToken(ctx, SEED_USER_ID, ['User.ReadWrite.All'], 'api://other');
    const res = await call('POST', USERS, userBody('anon'), other);
    expect(res.statusCode).toBe(401);
  });

  it('403 for a delegated token without a write scope, on every write', async () => {
    const token = await delegatedToken(ctx, SEED_USER_ID, ['openid', 'User.Read']);
    const calls: [Parameters<typeof call>[0], string, unknown][] = [
      ['POST', USERS, userBody('nope')],
      ['PATCH', `${USERS}/${SEED_USER_ID}`, { displayName: 'X' }],
      ['DELETE', `${USERS}/${SEED_USER_ID}`, undefined],
      ['POST', `${USERS}/${SEED_USER_ID}/revokeSignInSessions`, undefined],
      ['DELETE', '/graph/v1.0/directory/deletedItems/x', undefined],
    ];
    for (const [method, url, body] of calls) {
      const res = await call(method, url, body, token);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      const err = (res.json() as GraphError).error;
      expect(err.code).toBe('Authorization_RequestDenied');
      expect(err.message).toBe(GraphMessages.insufficientPrivileges);
    }
    expect(ctx.app.store.users.getById(SEED_USER_ID)).toBeDefined();
  });

  it('delegated tokens with a write scope may write', async () => {
    for (const scope of [
      'User.ReadWrite.All',
      'Directory.ReadWrite.All',
      'Directory.AccessAsUser.All',
    ]) {
      const token = await delegatedToken(ctx, SEED_USER_ID, ['openid', scope]);
      const res = await call('POST', USERS, userBody(`sc${scope.length}`), token);
      expect(res.statusCode, scope).toBe(201);
    }
  });
});

describe('POST /users', () => {
  it('creates a user with the consumer shape and reads it back', async () => {
    const res = await call('POST', USERS, userBody('Sam'));
    expect(res.statusCode).toBe(201);
    expect(res.headers['content-type']).toContain('application/json');
    const body = res.json() as Record<string, unknown>;
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body['@odata.context']).toContain('$metadata#users/$entity');
    expect(body.userPrincipalName).toBe(`${body.id as string}@contoso.example`);
    expect(body.accountEnabled).toBe(true);
    expect(body.displayName).toBe('User Sam');

    const select = [EXT_LOGIN, EXT_AGE, EXT_TERMS, 'identities'].join(',');
    const read = await call('GET', `${USERS}/${body.id as string}?$select=${select}`);
    expect(read.statusCode).toBe(200);
    const got = read.json() as Record<string, unknown>;
    expect(got[EXT_LOGIN]).toBe('Sam');
    expect(got[EXT_AGE]).toBe(true);
    expect(got[EXT_TERMS]).toBe(true);
    // The issuer is stored verbatim; the e-mail identity is lower-cased.
    expect(got.identities).toEqual([
      {
        signInType: 'emailAddress',
        issuer: 'contoso.example',
        issuerAssignedId: 'sam@example.dev',
      },
      { signInType: 'userName', issuer: 'contoso.example', issuerAssignedId: 'Sam' },
    ]);
  });

  it('G1: generates <objectId>@<tenant domain> unless a UPN is given', async () => {
    const generated = await call('POST', USERS, userBody('MixedCase'));
    const created = generated.json() as { id: string; userPrincipalName: string };
    expect(created.userPrincipalName).toBe(`${created.id}@contoso.example`);

    const userNameOnly = await call(
      'POST',
      USERS,
      userBody('un', {
        identities: [
          { signInType: 'userName', issuer: 'contoso.example', issuerAssignedId: 'user-only' },
        ],
        mail: null,
      }),
    );
    const un = userNameOnly.json() as { id: string; userPrincipalName: string };
    expect(un.userPrincipalName).toBe(`${un.id}@contoso.example`);

    const explicit = await call(
      'POST',
      USERS,
      userBody('ex', { userPrincipalName: 'Given.Upn@example.dev', identities: undefined }),
    );
    expect((explicit.json() as { userPrincipalName: string }).userPrincipalName).toBe(
      'Given.Upn@example.dev',
    );

    const none = await call('POST', USERS, { displayName: 'No name', identities: [] });
    expect(none.statusCode).toBe(400);
    expect((none.json() as GraphError).error.message).toBe(
      GraphMessages.requiredValue('userPrincipalName'),
    );
  });

  it('G1: the domain falls back to <tenantId>.onmicrosoft.com without a tenant domain', async () => {
    await ctx.close();
    const base = ctx.config.directory!;
    ctx = await bootWritesApp({
      directory: { ...base, tenant: { ...base.tenant, domain: undefined } } as Config['directory'],
    });
    writer = await appOnlyToken(ctx.app);
    const res = await call('POST', USERS, userBody('nodomain'));
    const created = res.json() as { id: string; userPrincipalName: string };
    expect(created.userPrincipalName).toBe(`${created.id}@${T}.onmicrosoft.com`);
  });

  it('stores a federated identity as federated, with an opaque subject and no userName rules', async () => {
    await ctx.close();
    ctx = await bootWritesApp({ nativeAuth: true });
    writer = await appOnlyToken(ctx.app);
    const res = await call(
      'POST',
      USERS,
      userBody('fed', {
        userPrincipalName: 'fed.user@example.dev',
        passwordProfile: undefined,
        identities: [
          { signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'auth0|abc' },
        ],
      }),
    );
    expect(res.statusCode).toBe(201);
    const id = (res.json() as { id: string }).id;
    const read = await call('GET', `${USERS}/${id}?$select=identities`);
    expect((read.json() as { identities: unknown }).identities).toEqual([
      { signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'auth0|abc' },
    ]);

    const initiate = await ctx.app.inject({
      method: 'POST',
      url: `/${T}/oauth2/v2.0/initiate`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        client_id: SPA_APP_ID,
        username: 'fed.user@example.dev',
        challenge_type: 'password oob redirect',
      }).toString(),
    });
    expect(initiate.json()).toEqual({ challenge_type: 'redirect' });

    const longSub = await call(
      'POST',
      USERS,
      userBody('fed2', {
        identities: [
          { signInType: 'federated', issuer: 'google.com', issuerAssignedId: 'x'.repeat(65) },
        ],
      }),
    );
    expect(longSub.statusCode).toBe(400);
  });

  it('G2: an identity is unique per (issuer, issuerAssignedId), case-insensitively', async () => {
    const identity = (issuer: string, id: string) => [
      { signInType: 'userName', issuer, issuerAssignedId: id },
    ];
    await create('pair', { identities: identity('contoso.example', 'Shared-Name'), mail: null });
    const sameIssuerOtherCase = await call(
      'POST',
      USERS,
      userBody('p2', { identities: identity('CONTOSO.example', 'shared-NAME'), mail: null }),
    );
    expect(sameIssuerOtherCase.statusCode).toBe(400);
    expect((sameIssuerOtherCase.json() as GraphError).error.message).toBe(
      GraphMessages.conflict('identities'),
    );

    const otherIssuer = await call(
      'POST',
      USERS,
      userBody('p3', { identities: identity('other.example', 'Shared-Name'), mail: null }),
    );
    expect(otherIssuer.statusCode).toBe(201);
    // The same pair twice in one body.
    const twice = await call(
      'POST',
      USERS,
      userBody('p4', {
        identities: [...identity('a.example', 'twin'), ...identity('A.example', 'TWIN')],
        mail: null,
      }),
    );
    expect(twice.statusCode).toBe(400);
  });

  it('G2: the UPN is unique on its own, not against identity values', async () => {
    await create('upnown', { userPrincipalName: 'Held@example.dev', identities: undefined });
    const dupUpn = await call(
      'POST',
      USERS,
      userBody('u2', { userPrincipalName: 'HELD@example.dev', identities: undefined }),
    );
    expect(dupUpn.statusCode).toBe(400);
    expect((dupUpn.json() as GraphError).error.message).toBe(
      GraphMessages.conflict('userPrincipalName'),
    );

    // An identity whose value equals another user's UPN is a different property: allowed.
    const identityEqualsUpn = await call(
      'POST',
      USERS,
      userBody('u3', {
        identities: [
          {
            signInType: 'emailAddress',
            issuer: 'contoso.example',
            issuerAssignedId: 'held@example.dev',
          },
        ],
        mail: null,
      }),
    );
    expect(identityEqualsUpn.statusCode).toBe(201);
    // A UPN equal to another user's identity value is allowed too (different properties).
    await create('u3id');
    const upnEqualsIdentity = await call(
      'POST',
      USERS,
      userBody('u4', { userPrincipalName: 'u3id@example.dev', identities: undefined, mail: null }),
    );
    expect(upnEqualsIdentity.statusCode).toBe(201);
  });

  it('G3: validates userName characters and identity length limits', async () => {
    let n = 0;
    const withIdentity = (signInType: string, issuer: string, id: string) =>
      call(
        'POST',
        USERS,
        userBody('g3', {
          identities: [{ signInType, issuer, issuerAssignedId: id }],
          userPrincipalName: `g3-${n++}@example.dev`,
          mail: null,
        }),
      );
    for (const bad of [
      '-leading',
      '_leading',
      'has space',
      'dot.ted',
      'caf\u00e9',
      'a'.repeat(65),
    ]) {
      const res = await withIdentity('userName', 'contoso.example', bad);
      expect(res.statusCode, bad).toBe(400);
      expect((res.json() as GraphError).error.message).toBe(
        GraphMessages.invalidValue('identities'),
      );
    }
    for (const good of ['a', '1abc', 'a-b_c1', 'x'.repeat(64)]) {
      expect((await withIdentity('userName', 'contoso.example', good)).statusCode, good).toBe(201);
    }
    const longEmail = `${'e'.repeat(60)}@example.dev`;
    expect((await withIdentity('emailAddress', 'contoso.example', longEmail)).statusCode).toBe(400);
    expect((await withIdentity('userName', 'i'.repeat(513), 'issuer-too-long')).statusCode).toBe(
      400,
    );
    expect((await withIdentity('userName', 'i'.repeat(512), 'issuer-max')).statusCode).toBe(201);
  });

  it('honours accountEnabled and defaults it to true', async () => {
    const off = await create('dis', { accountEnabled: false });
    expect(ctx.app.store.users.getById(off.id)?.accountEnabled).toBe(false);
    const dflt = await create('dflt');
    expect(ctx.app.store.users.getById(dflt.id)?.accountEnabled).toBe(true);
  });

  it('the password works for sign-in, with the e-mail and the userName identity', async () => {
    await create('Sam');
    const byEmail = await passwordSignIn(ctx.app, 'sam@example.dev', 'Passw0rd!x');
    expect(byEmail.statusCode).toBe(302);
    const byUserName = await passwordSignIn(ctx.app, 'Sam', 'Passw0rd!x');
    expect(byUserName.statusCode).toBe(302);
    const wrong = await passwordSignIn(ctx.app, 'sam@example.dev', 'Wrong-password');
    expect(wrong.statusCode).not.toBe(302);
  });

  it('creates a user without a password profile, who cannot sign in', async () => {
    const user = await create('nopw', { passwordProfile: undefined });
    expect(ctx.app.store.users.getById(user.id)?.hasPassword).toBe(false);
    const res = await passwordSignIn(ctx.app, 'nopw@example.dev', 'anything-at-all');
    expect(res.statusCode).not.toBe(302);
  });

  it('answers every conflict with the exact prefix and 400 Request_BadRequest', async () => {
    await create('dup', { userPrincipalName: 'dup@example.dev' });
    const conflicts: Record<string, unknown>[] = [
      // identity value held by another user
      userBody('other', {
        identities: [
          {
            signInType: 'emailAddress',
            issuer: 'contoso.example',
            issuerAssignedId: 'DUP@example.dev',
          },
        ],
      }),
      // userName identity held by another user
      userBody('other2', {
        identities: [
          { signInType: 'userName', issuer: 'contoso.example', issuerAssignedId: 'dup' },
        ],
        userPrincipalName: 'fresh@example.dev',
      }),
      // UPN held by another user
      userBody('other3', { userPrincipalName: 'dup@example.dev', identities: undefined }),
      // mail held by another user
      userBody('other4', { mail: 'DUP@example.dev' }),
      // the same identity twice in one body
      userBody('twice', {
        identities: [
          {
            signInType: 'emailAddress',
            issuer: 'contoso.example',
            issuerAssignedId: 'TWICE@example.dev',
          },
          {
            signInType: 'emailAddress',
            issuer: 'contoso.example',
            issuerAssignedId: 'TWICE@example.dev',
          },
        ],
      }),
    ];
    for (const body of conflicts) {
      const res = await call('POST', USERS, body);
      expect(res.statusCode, res.body).toBe(400);
      const err = (res.json() as GraphError).error;
      expect(err.code).toBe('Request_BadRequest');
      expect(err.message.startsWith(CONFLICT_PREFIX)).toBe(true);
    }
    expect(ctx.app.store.users.findBySignInName('twice@example.dev')).toBeUndefined();
  });

  it('names the property in the conflict message', async () => {
    await create('named', { userPrincipalName: 'named@example.dev' });
    const byIdentity = await call('POST', USERS, userBody('named'));
    expect((byIdentity.json() as GraphError).error.message).toBe(
      GraphMessages.conflict('identities'),
    );
    const byUpn = await call(
      'POST',
      USERS,
      userBody('n2', { userPrincipalName: 'named@example.dev', identities: undefined }),
    );
    expect((byUpn.json() as GraphError).error.message).toBe(
      GraphMessages.conflict('userPrincipalName'),
    );
    const byMail = await call('POST', USERS, userBody('n3', { mail: 'named@example.dev' }));
    expect((byMail.json() as GraphError).error.message).toBe(
      GraphMessages.conflict('proxyAddresses'),
    );
  });

  it('rejects a short password with the exact complexity message', async () => {
    const res = await call(
      'POST',
      USERS,
      userBody('short', { passwordProfile: { password: 'short' } }),
    );
    expect(res.statusCode).toBe(400);
    const err = (res.json() as GraphError).error;
    expect(err.code).toBe('Request_BadRequest');
    expect(err.message).toBe(
      'The specified password does not comply with password complexity requirements. Please provide a different password.',
    );
    expect(ctx.app.store.users.findBySignInName('short@example.dev')).toBeUndefined();
  });

  it('G4: rejects a long-enough but too-weak password with the complexity message', async () => {
    const res = await call(
      'POST',
      USERS,
      userBody('weak', { passwordProfile: { password: 'a'.repeat(8) } }),
    );
    expect(res.statusCode).toBe(400);
    expect((res.json() as GraphError).error.message).toBe(GraphMessages.passwordComplexity);
    expect(ctx.app.store.users.findBySignInName('weak@example.dev')).toBeUndefined();
  });

  it('validates extension properties strictly', async () => {
    const unknown = await call('POST', USERS, userBody('e1', { [`${EXT_LOGIN}Nope`]: 'x' }));
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as GraphError).error.message).toBe(
      GraphMessages.unknownProperty(`${EXT_LOGIN}Nope`),
    );

    const foreign = await call(
      'POST',
      USERS,
      userBody('e2', { extension_00000000000000000000000000000000_Login: 'x' }),
    );
    expect(foreign.statusCode).toBe(400);

    for (const [key, value] of [
      [EXT_AGE, 'true'],
      [EXT_LOGIN, 5],
      [EXT_VISITS, '7'],
      [EXT_VISITS, 1.5],
    ] as const) {
      const res = await call('POST', USERS, userBody('e3', { [key]: value }));
      expect(res.statusCode, `${key}=${String(value)}`).toBe(400);
      expect((res.json() as GraphError).error.message).toBe(GraphMessages.invalidValue(key));
    }

    const ok = await create('e4', { [EXT_VISITS]: 7, [EXT_AGE]: null });
    const read = await call('GET', `${USERS}/${ok.id}?$select=${EXT_VISITS},${EXT_AGE}`);
    const got = read.json() as Record<string, unknown>;
    expect(got[EXT_VISITS]).toBe(7);
    expect(got).not.toHaveProperty(EXT_AGE);
  });

  it('rejects extensions when the directory declares no extensionAppId', async () => {
    await ctx.close();
    ctx = await bootWritesApp({
      directory: { ...ctx.config.directory!, extensionAppId: null, customAttributes: [] },
    });
    writer = await appOnlyToken(ctx.app);
    const res = await call('POST', USERS, userBody('noext'));
    expect(res.statusCode).toBe(400);
    expect((res.json() as GraphError).error.message).toBe(GraphMessages.unknownProperty(EXT_LOGIN));
    const plain = await call(
      'POST',
      USERS,
      userBody('noext', { [EXT_LOGIN]: undefined, [EXT_AGE]: undefined, [EXT_TERMS]: undefined }),
    );
    expect(plain.statusCode).toBe(201);
  });

  it('rejects bad bodies', async () => {
    const cases: [string, unknown, string][] = [
      [
        'no displayName',
        { userPrincipalName: 'a@example.dev' },
        GraphMessages.requiredValue('displayName'),
      ],
      [
        'bad @odata.type',
        userBody('t', { '@odata.type': '#microsoft.graph.group' }),
        GraphMessages.invalidValue('@odata.type'),
      ],
      [
        'accountEnabled type',
        userBody('t', { accountEnabled: 'yes' }),
        GraphMessages.invalidValue('accountEnabled'),
      ],
      [
        'bad signInType',
        userBody('t', {
          identities: [{ signInType: 'bogus', issuer: 'x', issuerAssignedId: 'y' }],
        }),
        GraphMessages.invalidValue('identities'),
      ],
      [
        'no issuer',
        userBody('t', { identities: [{ signInType: 'userName', issuerAssignedId: 'y' }] }),
        GraphMessages.invalidValue('identities'),
      ],
      [
        'bad e-mail identity',
        userBody('t', {
          identities: [
            { signInType: 'emailAddress', issuer: 'x', issuerAssignedId: 'not-an-email' },
          ],
        }),
        GraphMessages.invalidValue('identities'),
      ],
      ['mail type', userBody('t', { mail: 5 }), GraphMessages.invalidValue('mail')],
      [
        'passwordPolicies type',
        userBody('t', { passwordPolicies: 5 }),
        GraphMessages.invalidValue('passwordPolicies'),
      ],
      [
        'force flag type',
        userBody('t', {
          passwordProfile: { password: 'Passw0rd!x', forceChangePasswordNextSignIn: 'no' },
        }),
        GraphMessages.invalidValue('forceChangePasswordNextSignIn'),
      ],
      ['array body', [], GraphMessages.emptyPayload],
      ['null body', 'null', GraphMessages.emptyPayload],
    ];
    for (const [name, body, message] of cases) {
      const res = await call('POST', USERS, body);
      expect(res.statusCode, name).toBe(400);
      const err = (res.json() as GraphError).error;
      expect(err.code, name).toBe('Request_BadRequest');
      expect(err.message, name).toBe(message);
    }
  });

  it('an empty body is an empty payload; malformed JSON is BadRequest', async () => {
    const empty = await graphCall(ctx.app, 'POST', USERS, writer, undefined, {
      'content-type': 'application/json',
    });
    expect(empty.statusCode).toBe(400);
    expect((empty.json() as GraphError).error.message).toBe(GraphMessages.emptyPayload);

    const bad = await call('POST', USERS, '{not json');
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as GraphError).error.code).toBe('BadRequest');
    expect((bad.json() as GraphError).error.innerError['request-id']).toBeTruthy();
  });

  it('L2: keeps Fastify 4xx statuses with code BadRequest (415 for an unsupported media type)', async () => {
    const res = await graphCall(ctx.app, 'POST', USERS, writer, 'displayName=x', {
      'content-type': 'application/xml',
    });
    expect(res.statusCode).toBe(415);
    const err = (res.json() as GraphError).error;
    expect(err.code).toBe('BadRequest');
    expect(err.innerError['request-id']).toBeTruthy();
  });

  it('ignores properties the emulator does not store', async () => {
    const res = await call(
      'POST',
      USERS,
      userBody('extra', { jobTitle: 'Dev', usageLocation: 'NL' }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty('jobTitle');
  });
});

describe('PATCH /users/{id}', () => {
  it('disables the account: refresh is refused with AADSTS50057, no new sign-in', async () => {
    const user = await create('pat');
    const refresh = ctx.app.tokenService.issueRefreshToken({
      appId: SPA_APP_ID,
      userId: user.id,
      scopes: ['openid', 'offline_access'],
    });
    const res = await call('PATCH', `${USERS}/${user.id}`, { accountEnabled: false });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    const redeemed = await redeemRefresh(ctx.app, refresh);
    expect(redeemed.statusCode).toBe(400);
    expect((redeemed.json() as { error_codes: number[] }).error_codes).toEqual([50057]);
    const signIn = await passwordSignIn(ctx.app, 'pat@example.dev', 'Passw0rd!x');
    expect(signIn.statusCode).not.toBe(302);
  });

  it('updates profile fields and merges or clears extensions', async () => {
    const user = await create('prof');
    const res = await call('PATCH', `${USERS}/${user.id}`, {
      displayName: 'Renamed',
      givenName: 'Re',
      surname: 'Named',
      mail: 'renamed@example.dev',
      [EXT_LOGIN]: 'changed',
      [EXT_VISITS]: 3,
      [EXT_AGE]: null,
    });
    expect(res.statusCode).toBe(204);
    const stored = ctx.app.store.users.getById(user.id)!;
    expect(stored).toMatchObject({
      displayName: 'Renamed',
      givenName: 'Re',
      surname: 'Named',
      mail: 'renamed@example.dev',
    });
    // Merged: Login and VisitCount changed, AgeConfirmation15 removed, TermsAndPrivacyConsent kept.
    expect(stored.customAttributes).toEqual({
      Login: 'changed',
      TermsAndPrivacyConsent: true,
      VisitCount: 3,
    });
    const clear = await call('PATCH', `${USERS}/${user.id}`, { givenName: null });
    expect(clear.statusCode).toBe(204);
    expect(ctx.app.store.users.getById(user.id)).toMatchObject({ givenName: null });
  });

  it('G5: mail cannot be cleared', async () => {
    const user = await create('nomailnull');
    for (const mail of [null, '']) {
      const res = await call('PATCH', `${USERS}/${user.id}`, { mail });
      expect(res.statusCode).toBe(400);
      expect((res.json() as GraphError).error.message).toBe(GraphMessages.mailCannotBeNull);
    }
    expect(ctx.app.store.users.getById(user.id)?.mail).toBe('nomailnull@example.dev');
  });

  it('L3: a passwordProfile with only force-change flags keeps the password', async () => {
    const user = await create('flagonly');
    const res = await call('PATCH', `${USERS}/${user.id}`, {
      passwordProfile: { forceChangePasswordNextSignIn: true },
    });
    expect(res.statusCode).toBe(204);
    expect((await passwordSignIn(ctx.app, 'flagonly@example.dev', 'Passw0rd!x')).statusCode).toBe(
      302,
    );
    const create400 = await call(
      'POST',
      USERS,
      userBody('flagpost', { passwordProfile: { forceChangePasswordNextSignIn: true } }),
    );
    expect(create400.statusCode).toBe(400);
  });

  it('changes the password', async () => {
    const user = await create('pw');
    const res = await call('PATCH', `${USERS}/${user.id}`, {
      passwordProfile: { password: 'N3w-Passw0rd' },
    });
    expect(res.statusCode).toBe(204);
    expect((await passwordSignIn(ctx.app, 'pw@example.dev', 'Passw0rd!x')).statusCode).not.toBe(
      302,
    );
    expect((await passwordSignIn(ctx.app, 'pw@example.dev', 'N3w-Passw0rd')).statusCode).toBe(302);

    const short = await call('PATCH', `${USERS}/${user.id}`, {
      passwordProfile: { password: 'x' },
    });
    expect(short.statusCode).toBe(400);
    expect((short.json() as GraphError).error.message).toBe(GraphMessages.passwordComplexity);
  });

  it('rejects a mail held by another user but allows keeping its own', async () => {
    const a = await create('mail-a');
    await create('mail-b');
    const clash = await call('PATCH', `${USERS}/${a.id}`, { mail: 'mail-b@example.dev' });
    expect(clash.statusCode).toBe(400);
    expect((clash.json() as GraphError).error.message.startsWith(CONFLICT_PREFIX)).toBe(true);
    const own = await call('PATCH', `${USERS}/${a.id}`, { mail: 'MAIL-A@example.dev' });
    expect(own.statusCode).toBe(204);
  });

  it('addresses the user by UPN, 404s for an unknown user, 400s for a bad body', async () => {
    await create('byupn', { userPrincipalName: 'byupn@example.dev' });
    const res = await call('PATCH', `${USERS}/byupn@example.dev`, { displayName: 'By UPN' });
    expect(res.statusCode).toBe(204);
    expect(ctx.app.store.users.getByUpn('byupn@example.dev')?.displayName).toBe('By UPN');

    const missing = await call('PATCH', `${USERS}/00000000-0000-0000-0000-000000000000`, {
      displayName: 'x',
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as GraphError).error.code).toBe('Request_ResourceNotFound');

    const bad = await call('PATCH', `${USERS}/byupn@example.dev`, { accountEnabled: 'no' });
    expect(bad.statusCode).toBe(400);
    const unknown = await call('PATCH', `${USERS}/byupn@example.dev`, { [`${EXT_LOGIN}X`]: 'a' });
    expect(unknown.statusCode).toBe(400);
  });
});

describe('DELETE /users/{id} and deletedItems', () => {
  it('deletes a user, records it, drops its grants and 404s the second time', async () => {
    const user = await create('gone');
    const refresh = ctx.app.tokenService.issueRefreshToken({
      appId: SPA_APP_ID,
      userId: user.id,
      scopes: ['openid', 'offline_access'],
    });
    const res = await call('DELETE', `${USERS}/${user.id}`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(ctx.app.store.users.getById(user.id)).toBeUndefined();
    expect(ctx.app.store.deletedItems.get(user.id)?.kind).toBe('user');
    expect((await redeemRefresh(ctx.app, refresh)).statusCode).toBe(400);
    // Hard delete: the sign-in names are free again at once.
    expect(ctx.app.store.users.findBySignInName('gone@example.dev')).toBeUndefined();

    const again = await call('DELETE', `${USERS}/${user.id}`);
    expect(again.statusCode).toBe(404);
    expect((again.json() as GraphError).error.code).toBe('Request_ResourceNotFound');
  });

  it('deletes by UPN', async () => {
    await create('upn-del', { userPrincipalName: 'upn-del@example.dev' });
    const res = await call('DELETE', `${USERS}/upn-del@example.dev`);
    expect(res.statusCode).toBe(204);
  });

  it('permanently deletes a deleted item: 204, then 404; a live id is 404', async () => {
    const user = await create('purge');
    expect((await call('DELETE', `${USERS}/${user.id}`)).statusCode).toBe(204);
    const url = `/graph/v1.0/directory/deletedItems/${user.id}`;
    expect((await call('DELETE', url)).statusCode).toBe(204);
    expect(ctx.app.store.deletedItems.get(user.id)).toBeUndefined();
    const second = await call('DELETE', url);
    expect(second.statusCode).toBe(404);
    expect((second.json() as GraphError).error.code).toBe('Request_ResourceNotFound');

    const live = await call('DELETE', `/graph/v1.0/directory/deletedItems/${SEED_USER_ID}`);
    expect(live.statusCode).toBe(404);

    // L6: a stale row for a live user (a seed user back after a restart) is dropped, still 404.
    ctx.app.store.deletedItems.record(SEED_USER_ID, 'user');
    expect(
      (await call('DELETE', `/graph/v1.0/directory/deletedItems/${SEED_USER_ID}`)).statusCode,
    ).toBe(404);
    expect(ctx.app.store.deletedItems.get(SEED_USER_ID)).toBeUndefined();
    expect(ctx.app.store.users.getById(SEED_USER_ID)).toBeDefined();
  });
});

describe('POST /users/{id}/revokeSignInSessions', () => {
  it('revokes refresh tokens and SSO sessions; access tokens stay valid', async () => {
    const signIn = await passwordSignIn(ctx.app, SEED_USER_UPN, SEED_USER_PASSWORD);
    expect(signIn.statusCode).toBe(302);
    const cookie = signIn.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    expect(cookie).not.toBe('');
    const silent = (): Promise<LightMyRequestResponse> =>
      ctx.app.inject({
        method: 'GET',
        url: `/${T}/oauth2/v2.0/authorize?${new URLSearchParams({
          client_id: SPA_APP_ID,
          response_type: 'code',
          redirect_uri: 'http://localhost:5173',
          scope: 'openid',
          code_challenge: 'x'.repeat(43),
          code_challenge_method: 'S256',
          prompt: 'none',
        }).toString()}`,
        headers: { cookie },
      });
    const before = await silent();
    expect(before.statusCode).toBe(302);
    expect(String(before.headers.location)).toContain('code=');

    const refresh = ctx.app.tokenService.issueRefreshToken({
      appId: SPA_APP_ID,
      userId: SEED_USER_ID,
      scopes: ['openid', 'offline_access'],
    });
    const access = await delegatedToken(ctx, SEED_USER_ID, ['openid', 'User.Read']);

    const res = await call('POST', `${USERS}/${SEED_USER_ID}/revokeSignInSessions`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { '@odata.context': string; value: boolean };
    expect(body.value).toBe(true);
    expect(body['@odata.context']).toContain('$metadata#Edm.Boolean');

    expect((await redeemRefresh(ctx.app, refresh)).statusCode).toBe(400);
    const afterRevoke = await silent();
    // The SSO session is gone: no silent redirect with a code any more.
    expect(String(afterRevoke.headers.location ?? '')).not.toContain('code=');
    // Access tokens live until expiry.
    expect((await call('GET', '/graph/v1.0/me', undefined, access)).statusCode).toBe(200);

    const missing = await call(
      'POST',
      `${USERS}/00000000-0000-0000-0000-000000000000/revokeSignInSessions`,
    );
    expect(missing.statusCode).toBe(404);
  });

  it('L5: also drops outstanding authorization and device codes', async () => {
    const code = ctx.app.tokenService.issueAuthCode({
      appId: SPA_APP_ID,
      userId: SEED_USER_ID,
      redirectUri: 'http://localhost:5173',
      scopes: ['openid'],
    });
    const count = (): number =>
      Number(
        (
          ctx.app.store.db
            .prepare('SELECT COUNT(*) AS n FROM authorization_codes WHERE user_id = ?')
            .get(SEED_USER_ID) as { n: number }
        ).n,
      );
    expect(code).toBeTruthy();
    expect(count()).toBe(1);
    const res = await call('POST', `${USERS}/${SEED_USER_ID}/revokeSignInSessions`);
    expect(res.statusCode).toBe(200);
    expect(count()).toBe(0);
  });

  it('needs no body and tolerates an empty JSON body', async () => {
    const res = await graphCall(
      ctx.app,
      'POST',
      `${USERS}/${SEED_USER_ID}/revokeSignInSessions`,
      writer,
      undefined,
      { 'content-type': 'application/json' },
    );
    expect(res.statusCode).toBe(200);
  });
});

describe('compat /v1.0 alias and error bodies', () => {
  it('/v1.0/* answers like /graph/v1.0/* on the compat host', async () => {
    const created = await call('POST', '/v1.0/users', userBody('alias'));
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;
    expect((await call('GET', `/v1.0/users/${id}`)).statusCode).toBe(200);
    expect((await call('PATCH', `/v1.0/users/${id}`, { displayName: 'A' })).statusCode).toBe(204);
    expect((await call('DELETE', `/v1.0/users/${id}`)).statusCode).toBe(204);
    const missing = await call('GET', `/v1.0/users/${id}`);
    const viaGraph = await call('GET', `${USERS}/${id}`);
    expect(missing.statusCode).toBe(viaGraph.statusCode);
    expect(missing.statusCode).toBe(404);
  });

  it('every error carries innerError and echoes client-request-id', async () => {
    const id = '5f1e0a52-7a0c-4b0c-9a55-1d2e3f4a5b6c';
    const responses = [
      await call('GET', `${USERS}/nobody@example.dev`, undefined, writer, {
        'client-request-id': id,
      }),
      await call('POST', USERS, {}, writer, { 'client-request-id': id }),
      await call('POST', USERS, userBody('x'), null, { 'client-request-id': id }),
      await call('DELETE', `${USERS}/nobody@example.dev`, undefined, writer, {
        'client-request-id': id,
      }),
    ];
    for (const res of responses) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      const inner = (res.json() as GraphError).error.innerError;
      expect(inner['client-request-id']).toBe(id);
      expect(inner['request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(inner.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    }
    const noHeader = await call('GET', `${USERS}/nobody@example.dev`);
    const inner = (noHeader.json() as GraphError).error.innerError;
    expect(inner['client-request-id']).toBe(inner['request-id']);
  });
});
