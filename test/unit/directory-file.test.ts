import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  DirectoryFileError,
  findJsonErrorOffset,
  deterministicChildId,
  loadDirectoryFile,
  parseDirectory,
} from '../../src/config/directoryFile.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const EXAMPLE_PATH = `${ROOT}entra-local.directory.example.json`;
const SCHEMA_PATH = `${ROOT}schemas/directory.v1.schema.json`;

const U1 = 'aaaaaaaa-1111-0000-0000-000000000001';
const U2 = 'aaaaaaaa-1111-0000-0000-000000000002';
const A1 = 'cccccccc-1111-0000-0000-000000000001';
const A2 = 'cccccccc-1111-0000-0000-000000000002';

function base(): Record<string, unknown> {
  return {
    version: 1,
    users: [{ id: U1, userPrincipalName: 'a@x.dev', displayName: 'A' }],
    groups: [],
    apps: [],
  };
}

function issuesOf(raw: unknown): { path: string; message: string }[] {
  try {
    parseDirectory(raw, 'test.json');
  } catch (err) {
    expect(err).toBeInstanceOf(DirectoryFileError);
    return (err as DirectoryFileError).issues;
  }
  throw new Error('expected parseDirectory to throw');
}

describe('directory file - parse + normalize', () => {
  it('parses the shipped example file', () => {
    const dir = loadDirectoryFile(EXAMPLE_PATH);
    expect(dir.users).toHaveLength(2);
    expect(dir.apps.map((a) => a.displayName)).toContain('Example mobile app');
    expect(dir.tenant.id).toBe('11111111-1111-1111-1111-111111111111');
    expect(dir.warnings).toEqual([]);
  });

  it('applies defaults and lower-cases ids', () => {
    const dir = parseDirectory({
      version: 1,
      users: [{ id: U1.toUpperCase(), userPrincipalName: 'a@x.dev', displayName: 'A' }],
      apps: [{ appId: A1.toUpperCase(), displayName: 'App' }],
    });
    expect(dir.includeBuiltInSeed).toBe(false);
    expect(dir.users[0]).toMatchObject({ id: U1, accountEnabled: true, password: undefined });
    expect(dir.apps[0]).toMatchObject({
      appId: A1,
      isConfidential: false,
      groupMembershipClaims: 'None',
      appIdUri: null,
      scopes: [],
      secrets: [],
    });
  });

  it('allows a top-level $schema and custom-scheme redirect URIs', () => {
    const dir = parseDirectory({
      $schema: './schemas/directory.v1.schema.json',
      version: 1,
      apps: [
        { appId: A1, displayName: 'm', redirectUris: [{ uri: 'myapp://auth', type: 'native' }] },
      ],
    });
    expect(dir.apps[0]!.redirectUris).toEqual([{ uri: 'myapp://auth', type: 'native' }]);
  });

  it('converts secret expiresAt to epoch seconds and joins allowedMemberTypes', () => {
    const dir = parseDirectory({
      version: 1,
      apps: [
        {
          appId: A1,
          displayName: 'd',
          isConfidential: true,
          secrets: [{ displayName: 's', value: 'v', expiresAt: '2030-01-01T00:00:00Z' }],
          appRoles: [{ value: 'R', displayName: 'R', allowedMemberTypes: ['User', 'Application'] }],
        },
      ],
    });
    expect(dir.apps[0]!.secrets[0]!.expiresAt).toBe(Date.parse('2030-01-01T00:00:00Z') / 1000);
    expect(dir.apps[0]!.appRoles[0]!.allowedMemberTypes).toBe('User,Application');
  });

  it('warns (does not fail) on unsupported optional claim names', () => {
    const dir = parseDirectory({
      version: 1,
      apps: [
        {
          appId: A1,
          displayName: 'x',
          optionalClaims: { accessToken: [{ name: 'xms_edov' }], idToken: [{ name: 'email' }] },
        },
      ],
    });
    expect(dir.warnings).toHaveLength(1);
    expect(dir.warnings[0]).toContain('xms_edov');
    expect(dir.warnings[0]).toContain('apps[0].optionalClaims.accessToken[0]');
  });
});

describe('directory file - deterministic child ids', () => {
  it('derives stable GUIDs from appId:kind:value', () => {
    const a = deterministicChildId(A1, 'scope', 'access_as_user');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deterministicChildId(A1, 'scope', 'access_as_user')).toBe(a);
    expect(deterministicChildId(A1.toUpperCase(), 'scope', 'access_as_user')).toBe(a);
    expect(deterministicChildId(A1, 'role', 'access_as_user')).not.toBe(a);
    expect(deterministicChildId(A2, 'scope', 'access_as_user')).not.toBe(a);
  });

  it('uses them when ids are omitted and keeps explicit ids', () => {
    const explicit = 'dddddddd-0000-0000-0000-000000000009';
    const dir = parseDirectory({
      version: 1,
      apps: [
        {
          appId: A1,
          displayName: 'a',
          appIdUri: 'api://a',
          isConfidential: true,
          scopes: [{ value: 's1' }, { value: 's2', id: explicit.toUpperCase() }],
          appRoles: [{ value: 'r1', displayName: 'r1', allowedMemberTypes: ['Application'] }],
          secrets: [{ displayName: 'dev', value: 'one' }],
        },
      ],
    });
    const app = dir.apps[0]!;
    expect(app.scopes[0]!.id).toBe(deterministicChildId(A1, 'scope', 's1'));
    expect(app.scopes[1]!.id).toBe(explicit);
    expect(app.appRoles[0]!.id).toBe(deterministicChildId(A1, 'role', 'r1'));
    expect(app.secrets[0]!.id).toBe(deterministicChildId(A1, 'secret', 'dev'));
  });

  it('never derives the secret id from the secret value', () => {
    const mk = (value: string): string =>
      parseDirectory({
        version: 1,
        apps: [
          {
            appId: A1,
            displayName: 'a',
            isConfidential: true,
            secrets: [{ displayName: 'dev', value }],
          },
        ],
      }).apps[0]!.secrets[0]!.id;
    expect(mk('first-value')).toBe(mk('second-value'));
    expect(mk('first-value')).toBe(deterministicChildId(A1, 'secret', 'dev'));
  });
});

describe('directory file - validation errors name the JSON path', () => {
  it('rejects unknown keys at every level (strict)', () => {
    expect(issuesOf({ ...base(), extra: 1 })[0]!.message).toMatch(/unrecognized/i);
    expect(
      issuesOf({
        version: 1,
        users: [{ id: U1, userPrincipalName: 'a', displayName: 'A', foo: 1 }],
      })[0]!.path,
    ).toBe('users[0]');
    expect(
      issuesOf({ version: 1, apps: [{ appId: A1, displayName: 'a', scopez: [] }] })[0]!.path,
    ).toBe('apps[0]');
    expect(
      issuesOf({
        version: 1,
        apps: [{ appId: A1, displayName: 'a', optionalClaims: { saml: [] } }],
      })[0]!.path,
    ).toBe('apps[0].optionalClaims');
  });

  it('requires version 1', () => {
    expect(issuesOf({ users: [] })[0]!.path).toBe('version');
    expect(issuesOf({ version: 2 })[0]!.path).toBe('version');
  });

  it('accepts access token version 1, 2 or null and rejects others', () => {
    for (const v of [1, 2, null]) {
      const dir = parseDirectory(
        { version: 1, apps: [{ appId: A1, displayName: 'a', requestedAccessTokenVersion: v }] },
        'test.json',
      );
      expect(dir.apps[0]!.requestedAccessTokenVersion).toBe(v);
    }
    const issues = issuesOf({
      version: 1,
      apps: [{ appId: A1, displayName: 'a', requestedAccessTokenVersion: 3 }],
    });
    expect(issues[0]!.path).toBe('apps[0].requestedAccessTokenVersion');
  });

  it('validates GUIDs and redirect URIs', () => {
    expect(
      issuesOf({
        version: 1,
        users: [{ id: 'nope', userPrincipalName: 'a', displayName: 'A' }],
      })[0]!.path,
    ).toBe('users[0].id');
    expect(
      issuesOf({
        version: 1,
        apps: [{ appId: A1, displayName: 'a', redirectUris: [{ uri: 'not a uri', type: 'web' }] }],
      })[0]!.path,
    ).toBe('apps[0].redirectUris[0].uri');
    expect(
      issuesOf({
        version: 1,
        apps: [
          { appId: A1, displayName: 'a', redirectUris: [{ uri: 'http://x', type: 'mobile' }] },
        ],
      })[0]!.path,
    ).toBe('apps[0].redirectUris[0].type');
  });

  it('enforces uniqueness (user ids, UPNs case-insensitive, group ids, appIds, appIdUris)', () => {
    const issues = issuesOf({
      version: 1,
      users: [
        { id: U1, userPrincipalName: 'A@x.dev', displayName: 'A' },
        { id: U1.toUpperCase(), userPrincipalName: 'a@X.dev', displayName: 'B' },
      ],
      groups: [
        { id: 'bbbbbbbb-0000-0000-0000-000000000001', displayName: 'g' },
        { id: 'bbbbbbbb-0000-0000-0000-000000000001', displayName: 'g2' },
      ],
      apps: [
        { appId: A1, displayName: 'a', appIdUri: 'api://X' },
        { appId: A1, displayName: 'b', appIdUri: 'api://x' },
      ],
    });
    expect(issues.map((i) => i.path)).toEqual(
      expect.arrayContaining([
        'users[1].id',
        'users[1].userPrincipalName',
        'groups[1].id',
        'apps[1].appId',
        'apps[1].appIdUri',
      ]),
    );
  });

  it('enforces per-app uniqueness of scope/role values, secret names and redirect URIs', () => {
    const paths = issuesOf({
      version: 1,
      apps: [
        {
          appId: A1,
          displayName: 'a',
          appIdUri: 'api://a',
          isConfidential: true,
          scopes: [{ value: 's' }, { value: 's' }],
          appRoles: [
            { value: 'r', displayName: 'r', allowedMemberTypes: ['User'] },
            { value: 'r', displayName: 'r2', allowedMemberTypes: ['User'] },
          ],
          secrets: [
            { displayName: 'd', value: '1' },
            { displayName: 'd', value: '2' },
          ],
          redirectUris: [
            { uri: 'http://a', type: 'web' },
            { uri: 'http://a', type: 'spa' },
          ],
        },
      ],
    }).map((i) => i.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'apps[0].scopes[1].value',
        'apps[0].appRoles[1].value',
        'apps[0].secrets[1].displayName',
        'apps[0].redirectUris[1].uri',
      ]),
    );
  });

  it('requires explicit child ids to be unique across apps', () => {
    const sharedScope = 'dddddddd-0000-0000-0000-0000000000d1';
    const sharedRole = 'dddddddd-0000-0000-0000-0000000000d2';
    const sharedSecret = 'dddddddd-0000-0000-0000-0000000000d3';
    const paths = issuesOf({
      version: 1,
      apps: [
        {
          appId: A1,
          displayName: 'a',
          appIdUri: 'api://a',
          isConfidential: true,
          scopes: [{ id: sharedScope, value: 's' }],
          appRoles: [
            { id: sharedRole, value: 'r', displayName: 'r', allowedMemberTypes: ['User'] },
          ],
          secrets: [{ id: sharedSecret, displayName: 'd', value: 'v' }],
        },
        {
          appId: A2,
          displayName: 'b',
          appIdUri: 'api://b',
          isConfidential: true,
          scopes: [{ id: sharedScope, value: 's' }],
          appRoles: [
            { id: sharedRole, value: 'r', displayName: 'r', allowedMemberTypes: ['User'] },
          ],
          secrets: [{ id: sharedSecret, displayName: 'd', value: 'v' }],
        },
      ],
    }).map((i) => i.path);
    expect([...paths].sort()).toEqual([
      'apps[1].appRoles[0].id',
      'apps[1].scopes[0].id',
      'apps[1].secrets[0].id',
    ]);
  });

  it('allows the same scope value on different apps', () => {
    expect(() =>
      parseDirectory({
        version: 1,
        apps: [
          { appId: A1, displayName: 'a', appIdUri: 'api://a', scopes: [{ value: 's' }] },
          { appId: A2, displayName: 'b', appIdUri: 'api://b', scopes: [{ value: 's' }] },
        ],
      }),
    ).not.toThrow();
  });

  it('requires group members to exist in the file and rejects duplicates', () => {
    const issues = issuesOf({
      version: 1,
      users: [{ id: U1, userPrincipalName: 'a', displayName: 'A' }],
      groups: [
        { id: 'bbbbbbbb-0000-0000-0000-000000000001', displayName: 'g', members: [U1, U2, U1] },
      ],
    });
    expect(issues.map((i) => i.path)).toEqual(['groups[0].members[1]', 'groups[0].members[2]']);
  });

  it('requires appIdUri when scopes are declared', () => {
    const issues = issuesOf({
      version: 1,
      apps: [{ appId: A1, displayName: 'a', scopes: [{ value: 's' }] }],
    });
    expect(issues).toEqual([
      { path: 'apps[0].appIdUri', message: 'is required when the app declares scopes' },
    ]);
  });

  it('reports JSON syntax errors by line and column without echoing file content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'el-dir-'));
    try {
      const path = join(dir, 'bad.json');
      const lines = [
        '{',
        '  "version": 1,',
        '  "users": [ {"password": "SuperSecret1!" "x": 1} ]',
        '}',
      ];
      writeFileSync(path, lines.join(String.fromCharCode(10)));
      let message = '';
      try {
        loadDirectoryFile(path);
      } catch (err) {
        message = (err as DirectoryFileError).message;
      }
      expect(message).toMatch(/invalid JSON in .* at line 3, column [0-9]+/);
      expect(message).not.toContain('SuperSecret1!');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the same JSON error position for a file saved with a UTF-8 BOM', () => {
    const dir = mkdtempSync(join(tmpdir(), 'el-dir-'));
    try {
      const content = ['{', '  "version": 1,', '  "users": [ {"password": Secr3t} ]', '}'].join(
        String.fromCharCode(10),
      );
      const plain = join(dir, 'plain.json');
      const bom = join(dir, 'bom.json');
      writeFileSync(plain, content);
      writeFileSync(bom, String.fromCharCode(0xfeff) + content);
      const location = (path: string): string => {
        try {
          loadDirectoryFile(path);
        } catch (err) {
          return (err as DirectoryFileError).message.replace(/^.* at /, '');
        }
        return '';
      };
      expect(location(plain)).toMatch(/^line 3, column [0-9]+/);
      expect(location(bom)).toBe(location(plain));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('locates JSON syntax errors itself (Node versions omit the position)', () => {
    const at = (text: string): number | undefined => findJsonErrorOffset(text);
    expect(at('{"a": 1}')).toBeUndefined();
    expect(at('[1, 2.5e3, "x\\u00e9", true, null, {}]')).toBeUndefined();
    expect(at('{"a": 1,}')).toBe(8);
    expect(at('{"a" 1}')).toBe(5);
    expect(at('{"a": 1')).toBe(7);
    expect(at('[1, x]')).toBe(4);
    expect(at('{"a": "b\nc"}')).toBe(8);
    expect(at('{} {}')).toBe(3);
    const lines = ['{', '  "a": 1,', '  "b": nope', '}'].join(String.fromCharCode(10));
    expect(at(lines)).toBe(lines.indexOf('nope'));
  });

  it('reports a clear error for unreadable or invalid files', () => {
    expect(() => loadDirectoryFile(`${ROOT}does-not-exist.json`)).toThrow(DirectoryFileError);
    expect(() => loadDirectoryFile(`${ROOT}package.json`)).toThrow(/version/);
  });
});

describe('directory file - JSON Schema agrees with zod', () => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as object;
  // ajv ships CJS with a default export; unwrap it for NodeNext typing.
  type Validate = ((d: unknown) => boolean) & { errors?: unknown };
  type AjvLike = { compile(schema: object): Validate };
  const unwrap = <T>(m: unknown): T => ((m as { default?: unknown }).default ?? m) as T;
  const Ajv = unwrap<new (o: object) => AjvLike>(AjvModule);
  const addFormats = unwrap<(a: AjvLike) => void>(addFormatsModule);
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const example = JSON.parse(readFileSync(EXAMPLE_PATH, 'utf8')) as Record<string, unknown>;

  const zodOk = (raw: unknown): boolean => {
    try {
      parseDirectory(raw);
      return true;
    } catch {
      return false;
    }
  };

  it('accepts the shipped example in both', () => {
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
    expect(zodOk(example)).toBe(true);
  });

  type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const mutate = (fn: (d: Doc) => void): Doc => {
    const copy = structuredClone(example) as Doc;
    fn(copy);
    return copy;
  };

  const cases: [string, Doc][] = [
    ['wrong version', mutate((d) => (d.version = 2))],
    ['missing version', mutate((d) => delete d.version)],
    ['unknown top-level key', mutate((d) => (d.nope = true))],
    ['unknown user key', mutate((d) => (d.users[0].nope = 1))],
    ['bad user id', mutate((d) => (d.users[0].id = 'x'))],
    ['bad redirect type', mutate((d) => (d.apps[1].redirectUris[0].type = 'mobile'))],
    ['redirect uri without scheme', mutate((d) => (d.apps[1].redirectUris[0].uri = 'localhost'))],
    ['role without member types', mutate((d) => (d.apps[0].appRoles[0].allowedMemberTypes = []))],
    ['token version 3', mutate((d) => (d.apps[0].requestedAccessTokenVersion = 3))],
    ['bad group claim mode', mutate((d) => (d.apps[0].groupMembershipClaims = 'Everything'))],
    ['scopes without appIdUri', mutate((d) => delete d.apps[0].appIdUri)],
    ['unknown optionalClaims key', mutate((d) => (d.apps[0].optionalClaims.saml = []))],
    ['bad secret expiry', mutate((d) => (d.apps[3].secrets[0].expiresAt = 'tomorrow'))],
    ['customAttributes without extensionAppId', mutate((d) => delete d.extensionAppId)],
    ['bad extensionAppId', mutate((d) => (d.extensionAppId = 'x'))],
    ['bad custom attribute dataType', mutate((d) => (d.customAttributes[0].dataType = 'float'))],
    ['unknown custom attribute key', mutate((d) => (d.customAttributes[0].nope = 1))],
    ['bad custom attribute name', mutate((d) => (d.customAttributes[0].name = '1x'))],
    ['bad identity signInType', mutate((d) => (d.users[0].identities[0].signInType = 'bogus'))],
    [
      'identity without issuerAssignedId',
      mutate((d) => delete d.users[0].identities[0].issuerAssignedId),
    ],
    ['unknown identity key', mutate((d) => (d.users[0].identities[0].nope = 1))],
    ['non-scalar user custom attribute', mutate((d) => (d.users[0].customAttributes.Company = {}))],
    ['unknown user flow key', mutate((d) => (d.userFlows[0].nope = 1))],
    ['user flow without displayName', mutate((d) => delete d.userFlows[0].displayName)],
    ['bad user flow application id', mutate((d) => (d.userFlows[0].applications[0] = 'x'))],
    ['unknown tenant key', mutate((d) => (d.tenant.nope = 1))],
  ];

  it.each(cases)('rejects in both: %s', (_name, doc) => {
    expect(validate(doc)).toBe(false);
    expect(zodOk(doc)).toBe(false);
  });

  it('accepts a minimal document in both', () => {
    const minimal = { version: 1 };
    expect(validate(minimal)).toBe(true);
    expect(zodOk(minimal)).toBe(true);
  });
});
